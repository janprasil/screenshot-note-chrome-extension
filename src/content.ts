// Isolated-world content script: buffers page events and answers collect requests.
import { DEFAULT_SETTINGS, NO_HOST, OFF, effectiveSettings, isRecording, recordingState } from './lib/defaults.ts';
import { collectElements, pageGeometry } from './lib/elements.ts';
import { CHANNEL_ACK, CHANNEL_HELLO, CHANNEL_READY, isChannelMessage, isNetworkEntry, type ChannelConfig } from './lib/page-channel.ts';
import { MAX_BUFFER_CHARS, entrySize, sanitizePageEntry } from './lib/page-entry.ts';
import { RingBuffer } from './lib/ring-buffer.ts';
import { isTrackSession, startPageTrack, type PageTrack } from './lib/track-page.ts';
import { PAGES_FLAG } from './lib/pages.ts';
import { TRACK_FLAG, type ElementDescription, type TrackFrame } from './lib/track.ts';
import type { HostState, PageEntry, PageInfo, RecordingState } from './lib/types.ts';

export interface CollectRequest {
  type: 'collect';
  since: number;
  includeElements: boolean;
  includeElementText: boolean;
}

export interface RecorderStatusRequest {
  type: 'recorder-status';
}

/** The worker asks this document to join or leave the element track (record.*). */
export interface TrackRequest {
  type: 'record-start' | 'record-stop';
}

/** This document asks to join the track; `resume` when its track still runs (its tab is active again). Answer: TrackSession. */
export interface TrackJoinRequest {
  type: 'record-join';
  resume?: true;
}

export interface TrackFrameMessage {
  type: 'record-frame';
  segment: number;
  frame: TrackFrame;
  elements: Record<string, ElementDescription>;
}

/** False: the document is no longer part of the track and stops. */
export interface TrackFrameReply {
  ok: boolean;
}

/** During a video: this document's address and title; `loaded` when it became the tab's page at `time` (loaded or restored). */
export interface PageStateMessage {
  type: 'page-state';
  time: number;
  url: string;
  title: string;
  loaded?: true;
}

/** During a video: an entry leaves the page at once, so it survives a navigation. */
export interface PageEntryMessage {
  type: 'page-entry';
  entry: PageEntry;
}

export interface CollectResponse {
  page: PageInfo;
  /** Date.now() when this document's content script started or the page was restored; network records are cut at its document request. */
  documentStart?: number;
  /** The page came back from the back/forward cache after documentStart. */
  restored?: boolean;
  entries: PageEntry[];
  elements?: ReturnType<typeof collectElements>;
}

// Cap for a single event, checked before parsing JSON.
const MAX_EVENT_CHARS = 4 * 1024 * 1024;

// Wall clock like webRequest timestamps; a restore from the back/forward cache starts a new period.
let documentStart = Date.now();
let restored = false;
globalThis.addEventListener?.('pageshow', (event) => {
  if (!(event as PageTransitionEvent).persisted) return;
  documentStart = Date.now();
  restored = true;
});

const buffer = new RingBuffer<PageEntry>(2_000, DEFAULT_SETTINGS.bufferMs, MAX_BUFFER_CHARS, entrySize);
let state: RecordingState = OFF;
// Entries from the page load arrive before the settings; they wait here and are dropped when recording turns out to be off.
let early: string[] | undefined = [];
let earlyChars = 0;

let port: MessagePort | undefined;
// The MAIN script confirmed the port; no further handshake is accepted.
let connected = false;
// Offered ports wait for ACK; the MAIN script may have taken any of them.
let pending: MessagePort[] = [];
const MAX_PENDING = 4;

function onEntry(data: unknown): void {
  if (typeof data !== 'string' || data.length > MAX_EVENT_CHARS) return;
  if (early) {
    earlyChars += data.length;
    if (earlyChars <= MAX_BUFFER_CHARS) early.push(data);
    return;
  }
  if (!isRecording(state)) return;
  try {
    const entry = sanitizePageEntry(JSON.parse(data));
    if (!entry || !recorded(entry)) return;
    const allowed = state.bodies ? entry : withoutBodies(entry);
    buffer.push(allowed);
    if (reporting) send({ type: 'page-entry', entry: allowed });
  } catch {
    // Ignore garbage.
  }
}

function connect(): void {
  if (pending.length >= MAX_PENDING) return;
  const channel = new MessageChannel();
  const offered = channel.port1;
  pending.push(offered);
  offered.onmessage = (event: MessageEvent) => {
    if (typeof event.data === 'object' && event.data?.type === CHANNEL_ACK) {
      if (connected) return offered.close();
      connected = true;
      port = offered;
      for (const other of pending) if (other !== offered) other.close();
      pending = [];
      sendConfig();
      return;
    }
    if (offered === port) onEntry(event.data);
  };
  window.postMessage({ type: CHANNEL_HELLO }, '*', [channel.port2]);
}

function sendConfig(): void {
  const config: ChannelConfig = { type: 'config', enabled: isRecording(state), console: state.console, network: state.network, recordBodies: state.bodies };
  if (connected) port?.postMessage(config);
}

window.addEventListener('message', (event) => {
  if (!connected && isChannelMessage(event, CHANNEL_READY)) connect();
});
connect();

function recorded(entry: PageEntry): boolean {
  return isNetworkEntry(entry) ? state.network : state.console;
}

let stored: { settings?: unknown; host?: unknown; disclosureSeen?: unknown } = {};

function readHost(value: unknown): HostState {
  if (!value || typeof value !== 'object') return NO_HOST;
  const raw = value as Record<string, unknown>;
  return { appRunning: raw.appRunning === true, sessionActive: raw.sessionActive === true };
}

function applyState(): void {
  const settings = effectiveSettings(stored.settings, stored.disclosureSeen);
  state = recordingState(settings, readHost(stored.host));
  buffer.setMaxAge(settings.bufferMs);
  // A source that is no longer recorded is dropped, not only left out of the bundle.
  buffer.replace(buffer.toArray().filter(recorded).map((entry) => (state.bodies ? entry : withoutBodies(entry))));
  sendConfig();
}

// Request bodies are not stored unless body recording is on.
function withoutBodies(entry: PageEntry): PageEntry {
  if (entry.kind !== 'request') return entry;
  const { requestBody: _request, responseBody: _response, truncated: _truncated, ...rest } = entry;
  return rest;
}

chrome.storage.local.get(['settings', 'host', 'disclosureSeen', TRACK_FLAG, PAGES_FLAG]).then(({ [TRACK_FLAG]: tracking, [PAGES_FLAG]: recordingPages, ...values }) => {
  if (recordingPages === true) reportPage();
  // A change that arrived before the first read is newer and wins.
  stored = { ...values, ...stored };
  applyState();
  const waiting = early ?? [];
  early = undefined;
  for (const entry of waiting) onEntry(entry);
  if (tracking === true) void joinTrack();
});

// ---------- pages of a video ----------

// The title has no event of its own; a page rarely changes it, so a slow check is enough.
const TITLE_CHECK_MS = 500;
let reporting: ReturnType<typeof setInterval> | undefined;
let reported = { url: '', title: '' };

function send(message: PageStateMessage | PageEntryMessage): void {
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

/** Reports this document as the tab's page and follows its address and title until the recording ends. */
function reportPage(): void {
  if (window.top !== window || reporting) return;
  // A prerendered page is not visible yet.
  if ((document as { prerendering?: boolean }).prerendering) {
    document.addEventListener('prerenderingchange', () => {
      documentStart = Date.now();
      void chrome.storage.local.get(PAGES_FLAG).then((values) => { if (values[PAGES_FLAG] === true) reportPage(); });
    }, { once: true });
    return;
  }
  reporting = setInterval(reportChange, TITLE_CHECK_MS);
  reported = { url: location.href, title: document.title };
  send({ type: 'page-state', time: documentStart, url: location.href, title: document.title, loaded: true });
}

function reportChange(): void {
  const { url, title } = reported;
  if (!reporting || (url === location.href && title === document.title)) return;
  // When the address changes the title is still that of the page being left.
  if (url !== location.href && title !== document.title) send({ type: 'page-state', time: Date.now(), url, title: document.title });
  reported = { url: location.href, title: document.title };
  send({ type: 'page-state', time: Date.now(), url: location.href, title: document.title });
}

function stopReporting(): void {
  clearInterval(reporting);
  reporting = undefined;
}

// Address changes without a load (history.pushState, hash routes).
(globalThis as { navigation?: EventTarget }).navigation?.addEventListener('currententrychange', reportChange);
globalThis.addEventListener?.('pagehide', reportChange);

// ---------- element track ----------

let track: PageTrack | undefined;
// A join waiting for the worker: the storage flag and record-start may both ask while the page loads.
let joining: Promise<void> | undefined;

function joinTrack(): Promise<void> {
  joining ??= askToJoin().finally(() => (joining = undefined));
  return joining;
}

/** Asks the worker for a track session; it answers only for the top frame of the tracked tab. */
async function askToJoin(): Promise<void> {
  if (window.top !== window) return;
  const request: TrackJoinRequest = track ? { type: 'record-join', resume: true } : { type: 'record-join' };
  const session = await chrome.runtime.sendMessage(request).catch(() => undefined);
  if (!isTrackSession(session)) return stopTrack();
  if (track) return track.resume(session);
  const started: PageTrack = startPageTrack(session, (frame, elements) => {
    const message: TrackFrameMessage = { type: 'record-frame', segment: frame.segment, frame, elements };
    void chrome.runtime.sendMessage(message)
      .then((reply: TrackFrameReply | undefined) => { if (reply?.ok !== true) stopTrack(started); })
      .catch(() => stopTrack(started));
  });
  track = started;
}

/** Stops the track; with a track only when it is still the current one. */
function stopTrack(which?: PageTrack): void {
  if (!track || (which && track !== which)) return;
  track.stop();
  track = undefined;
}

// A page restored from the back/forward cache rejoins as a new segment.
globalThis.addEventListener?.('pageshow', (event) => {
  if (!(event as PageTransitionEvent).persisted) return;
  // The page track stopped itself on pagehide; a resume would revive nothing.
  stopTrack();
  // Reported right away, so nothing the page logs meanwhile is lost; the worker ignores it when no video is recorded.
  if (reporting) {
    stopReporting();
    reportPage();
  }
  void chrome.storage.local.get([TRACK_FLAG, PAGES_FLAG]).then((values) => {
    if (values[TRACK_FLAG] === true) void joinTrack();
    if (values[PAGES_FLAG] === true) reportPage();
    else stopReporting();
  });
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PAGES_FLAG]) {
    if (changes[PAGES_FLAG].newValue === true) reportPage();
    else stopReporting();
  }
  if (area !== 'local' || (!changes.settings && !changes.host && !changes.disclosureSeen)) return;
  if (changes.settings) stored.settings = changes.settings.newValue;
  if (changes.host) stored.host = changes.host.newValue;
  if (changes.disclosureSeen) stored.disclosureSeen = changes.disclosureSeen.newValue;
  applyState();
});

// The DOM belongs to the page; an element map error must not break collect.
function safeElements(includeText: boolean): ReturnType<typeof collectElements> | undefined {
  try {
    return collectElements(includeText);
  } catch {
    return undefined;
  }
}

chrome.runtime.onMessage.addListener((message: CollectRequest | RecorderStatusRequest | TrackRequest, _sender, respond) => {
  if (window.top !== window) return false;
  if (message?.type === 'record-start') {
    void joinTrack();
    return false;
  }
  if (message?.type === 'record-stop') {
    stopTrack();
    return false;
  }
  if (message?.type === 'recorder-status') {
    respond({ connected });
    return false;
  }
  if (message?.type !== 'collect') return false;
  buffer.prune();
  const response: CollectResponse = {
    page: {
      url: location.href,
      title: document.title,
      userAgent: navigator.userAgent,
      language: navigator.language,
      geometry: pageGeometry(),
    },
    documentStart,
    restored,
    entries: buffer.since(message.since),
    elements: message.includeElements ? safeElements(message.includeElementText) : undefined,
  };
  respond(response);
  return false;
});
