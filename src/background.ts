// Service worker: records webRequest traffic per tab and serves capture requests from the Mac app.
import { MAX_BUNDLE_BYTES, buildFittingBundle, type BundleInput } from './lib/capture.ts';
import { DEFAULT_SETTINGS, MAX_SESSION_ID_CHARS, MAX_SESSIONS, NATIVE_HOST, OFF, WINDOW_TOLERANCE, effectiveSettings, isRecording, normalizePolicy, recordingState } from './lib/defaults.ts';
import { captureError, captureResult, extensionHello, hostCompatible, parseHostMessage, pong, protocolMismatch, protocolUpdate, recordError, recordResult, type CaptureErrorCode, type ExtensionToHost, type HostToExtension, type RecordingRef } from './lib/messages.ts';
import { PAGES_FLAG, PageRecording, readablePage } from './lib/pages.ts';
import { sanitizePageEntry } from './lib/page-entry.ts';
import { TRACK_FLAG, TrackStore, trackTime } from './lib/track.ts';
import type { HostState } from './lib/types.ts';
import { BODY_TRUNCATED } from './lib/redact.ts';
import { RingBuffer } from './lib/ring-buffer.ts';
import type { CaptureBundle, CapturePolicy, Header, NetworkEntry, RecorderSettings, RecordingState, Rect } from './lib/types.ts';
import type { CollectRequest, CollectResponse, PageEntryMessage, PageStateMessage, TrackFrameMessage, TrackFrameReply, TrackJoinRequest } from './content.ts';
import { networkStart } from './lib/network-start.ts';

type Stored = NetworkEntry & { time: number };

const MAX_PER_TAB = 500;
const MAX_REQUEST_BODY = 64 * 1024;
// Per-tab cap in characters, because the entry count alone does not bound memory.
const MAX_TAB_CHARS = 4 * 1024 * 1024;
const extensionVersion = chrome.runtime.getManifest().version;

// Nothing is recorded until settings load; the user may have switched recording off.
let settings: RecorderSettings = { ...DEFAULT_SETTINGS, mode: 'off' };
// Raw stored values behind `settings`: the user's settings and whether the first-run notice was confirmed.
let storedSettings: unknown;
let disclosureSeen: unknown;
// Sessions the Mac app reported open; they matter only in session mode.
const sessions = new Set<string>();
// The app is running (online hello from the bridge); without it nothing is recorded.
let appRunning = false;
// The app announced session messages in its hello.
let hostSessions = false;
// This worker has had a hello or a disconnect.
let hostKnown = false;
let state: RecordingState = OFF;
const tabs = new Map<number, { buffer: RingBuffer<Stored>; byId: Map<string, Stored> }>();
const dirty = new Set<number>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

// ---------- settings and persistence ----------

const ready = (async () => {
  const stored = await chrome.storage.local.get(['settings', 'disclosureSeen']);
  // A change that arrived before the first read is newer and wins.
  if (storedSettings === undefined) storedSettings = stored.settings;
  if (disclosureSeen === undefined) disclosureSeen = stored.disclosureSeen;
  settings = effectiveSettings(storedSettings, disclosureSeen);
  // A new worker has not heard from the app yet. After a worker restart the stored host state and the page recorder
  // stay as the previous worker left them, so open tabs keep their buffers; the first hello or disconnect replaces
  // them (hostKnown). Session storage is empty after a browser restart: then the app is not known to run.
  const { worker } = await chrome.storage.session.get('worker');
  if (!worker) await chrome.storage.local.set({ host: hostState() });
  // A track does not survive the worker; pages must not keep asking for it.
  await chrome.storage.local.remove([TRACK_FLAG, PAGES_FLAG]);
  await chrome.storage.session.set({ worker: true });
  state = recordingState(settings, hostState());
  registerBodyListener();
  const saved = await chrome.storage.session.get(null);
  for (const [key, value] of Object.entries(saved)) {
    if (!key.startsWith('net:')) continue;
    const tabId = Number(key.slice(4));
    const tab = tabState(tabId);
    tab.buffer.replace(value as Stored[]);
    // After the worker wakes up, expired entries are pruned from session storage too.
    tab.buffer.prune();
    for (const entry of tab.buffer.toArray()) tab.byId.set(entry.requestId, entry);
    markDirty(tabId);
  }
  // Restored buffers wait for the app's hello; only the settings can drop them now.
  const allowed = settingsAllow();
  if (!allowed.bodies) clearBodies();
  if (!allowed.network) dropNetwork();
  // A page recorder left registered by an older version would patch new pages until the first hello.
  if (!isRecording(allowed)) void syncPageRecorder(false);
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || (!changes.settings && !changes.disclosureSeen)) return;
  // Both keys decide; the one that did not change keeps its last known value.
  if (changes.settings) storedSettings = changes.settings.newValue;
  if (changes.disclosureSeen) disclosureSeen = changes.disclosureSeen.newValue;
  settings = effectiveSettings(storedSettings, disclosureSeen);
  for (const tab of tabs.values()) tab.buffer.setMaxAge(settings.bufferMs);
  applyState();
});

function hostState(): HostState {
  return { appRunning, sessionActive: sessions.size > 0 };
}

/** Recomputes what is recorded after a settings or host change; a source switched off is dropped right away. */
function applyState(): void {
  const before = state;
  state = recordingState(settings, hostState());
  if (!isRecording(state)) {
    dropTrack();
    dropPages();
  } else pages?.restrict(state);
  // Before the app answers, the recorder stays as the previous worker left it.
  if (hostKnown) void syncPageRecorder(!isRecording(before) && isRecording(state));
  registerBodyListener();
  // Dropped when recording of a source ends or the settings exclude it; an unknown host alone keeps restored buffers.
  const allowed = settingsAllow();
  if (!state.bodies && (before.bodies || !allowed.bodies)) clearBodies();
  if (!state.network && (before.network || !allowed.network)) dropNetwork();
}

/** What the settings alone allow, with a running app and an open session. */
function settingsAllow(): RecordingState {
  return recordingState(settings, { appRunning: true, sessionActive: true });
}

function dropNetwork(): void {
  pendingBodies.clear();
  tabs.clear();
  // Only the buffers; the worker marker must survive (see ready).
  void chrome.storage.session.get(null).then((saved) => chrome.storage.session.remove(Object.keys(saved).filter((key) => key.startsWith('net:'))));
}

/** Session start and end from the Mac app. */
function setSession(id: string, open: boolean): void {
  const was = sessions.size > 0;
  if (open && !sessions.has(id) && sessions.size < MAX_SESSIONS) sessions.add(id);
  if (!open) sessions.delete(id);
  if (was !== sessions.size > 0) hostChanged();
}

/** A new hello or a lost connection: all sessions end, the app state is set anew. */
function resetHost(running: boolean, sessionsSupported: boolean): void {
  // The app that started a track is gone or restarted.
  dropTrack();
  dropPages();
  hostSessions = sessionsSupported;
  // The first answer of a new worker is always written: storage may still hold the previous worker's state.
  const changed = !hostKnown || appRunning !== running || sessions.size > 0;
  hostKnown = true;
  appRunning = running;
  sessions.clear();
  if (changed) hostChanged();
}

// The content scripts follow `host` in local storage.
function hostChanged(): void {
  void chrome.storage.local.set({ host: hostState() });
  applyState();
}

// ---------- page recorder (MAIN world) ----------

const PAGE_RECORDER_ID = 'page-recorder';

// Calls run one after another; each reads the state when it starts, so a quick off → on cannot leave the recorder unregistered.
let recorderSync: Promise<void> = Promise.resolve();

/** The MAIN script is in pages only while console or network is recorded; switching on adds it to open tabs. */
function syncPageRecorder(injectOpenTabs: boolean): Promise<void> {
  recorderSync = recorderSync.then(() => applyPageRecorder(injectOpenTabs));
  return recorderSync;
}

async function applyPageRecorder(injectOpenTabs: boolean): Promise<void> {
  try {
    const wanted = isRecording(state);
    const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_RECORDER_ID] })).length > 0;
    if (wanted && !registered) {
      await chrome.scripting.registerContentScripts([
        { id: PAGE_RECORDER_ID, js: ['inject.js'], matches: ['<all_urls>'], runAt: 'document_start', world: 'MAIN', persistAcrossSessions: true },
      ]);
    }
    if (!wanted && registered) await chrome.scripting.unregisterContentScripts({ ids: [PAGE_RECORDER_ID] });
  } catch {
    // Registration is retried on the next settings change or worker start.
  }
  if (!isRecording(state) || !injectOpenTabs) return;
  for (const tab of await chrome.tabs.query({})) {
    if (tab.id === undefined || !/^https?:/.test(tab.url ?? '')) continue;
    // Tabs without a content script or with a connected recorder are skipped.
    const status = (await chrome.tabs.sendMessage(tab.id, { type: 'recorder-status' }, { frameId: 0 }).catch(() => undefined)) as { connected?: boolean } | undefined;
    if (!status || status.connected) continue;
    await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: 'MAIN', files: ['inject.js'] }).catch(() => undefined);
  }
}

function tabState(tabId: number) {
  let state = tabs.get(tabId);
  if (!state) {
    state = { buffer: new RingBuffer<Stored>(MAX_PER_TAB, settings.bufferMs, MAX_TAB_CHARS, storedSize), byId: new Map() };
    tabs.set(tabId, state);
  }
  return state;
}

/** Approximate entry size in characters. */
function storedSize(entry: Stored): number {
  let size = 200 + entry.url.length + (entry.requestBody?.length ?? 0) + (entry.error?.length ?? 0);
  for (const header of [...(entry.requestHeaders ?? []), ...(entry.responseHeaders ?? [])]) size += header.name.length + header.value.length;
  return size;
}

/** The entry changed after insertion; recompute its size and persist it. */
function changed(tabId: number, entry: Stored): void {
  tabs.get(tabId)?.buffer.resize(entry);
  pages?.changed(entry);
  markDirty(tabId);
}

function markDirty(tabId: number): void {
  dirty.add(tabId);
  flushTimer ??= setTimeout(flush, 1_000);
}

// Session storage is memory-only, it survives service worker restarts but not browser restarts.
async function flush(): Promise<boolean> {
  flushTimer = undefined;
  const items: Record<string, Stored[]> = {};
  for (const tabId of dirty) {
    const state = tabs.get(tabId);
    if (!state) continue;
    state.buffer.prune();
    items[`net:${tabId}`] = state.buffer.toArray();
    state.byId = new Map(items[`net:${tabId}`].map((entry) => [entry.requestId, entry]));
  }
  dirty.clear();
  try {
    await chrome.storage.session.set(items);
    return true;
  } catch {
    // Quota exceeded, the in-memory buffer still works.
    return false;
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (track?.tabId === tabId) endTrack();
  if (pages?.tabId === tabId) pages.show(Date.now());
  tabs.delete(tabId);
  void chrome.storage.session.remove(`net:${tabId}`);
});

// ---------- webRequest recording ----------

const filter: chrome.webRequest.RequestFilter = { urls: ['<all_urls>'] };

function entryFor(details: { tabId: number; requestId: string }): Stored | undefined {
  if (!state.network || details.tabId < 0) return undefined;
  return tabs.get(details.tabId)?.byId.get(details.requestId) ?? pages?.find(details.requestId);
}

const pendingBodies = new Map<string, string>();

chrome.webRequest.onBeforeRequest.addListener(
  (details): undefined => {
    if (!state.network || details.tabId < 0) return;
    const tab = tabState(details.tabId);
    const entry: Stored = {
      requestId: details.requestId,
      tabId: details.tabId,
      url: details.url,
      method: details.method,
      type: details.type,
      initiator: details.initiator,
      startTime: details.timeStamp,
      time: details.timeStamp,
    };
    const body = pendingBodies.get(details.requestId);
    pendingBodies.delete(details.requestId);
    if (body !== undefined && state.bodies) entry.requestBody = body;
    tab.buffer.push(entry);
    tab.byId.set(entry.requestId, entry);
    pages?.request(entry, details.documentId);
    markDirty(details.tabId);
  },
  filter,
);

// Bodies come from a separate listener, registered only while body recording is on.
function onRequestBody(details: chrome.webRequest.OnBeforeRequestDetails): undefined {
  if (!state.bodies || details.tabId < 0) return;
  const body = requestBodyText(details.requestBody);
  if (body === undefined) return;
  const entry = entryFor(details);
  if (entry) {
    entry.requestBody = body;
    changed(details.tabId, entry);
    return;
  }
  // Listener order is not guaranteed; the main listener picks up the body.
  pendingBodies.set(details.requestId, body);
  if (pendingBodies.size > 100) pendingBodies.delete(pendingBodies.keys().next().value!);
}

function registerBodyListener(): void {
  const listening = chrome.webRequest.onBeforeRequest.hasListener(onRequestBody);
  if (state.bodies && !listening) chrome.webRequest.onBeforeRequest.addListener(onRequestBody, filter, ['requestBody']);
  if (!state.bodies && listening) chrome.webRequest.onBeforeRequest.removeListener(onRequestBody);
}

function clearBodies(): void {
  pendingBodies.clear();
  let found = false;
  for (const [tabId, state] of tabs) {
    for (const entry of state.buffer.toArray()) {
      if (entry.requestBody === undefined) continue;
      delete entry.requestBody;
      state.buffer.resize(entry);
      dirty.add(tabId);
      found = true;
    }
  }
  if (!found) return;
  // Stored bodies are cleared right away; on failure the session entries are deleted.
  if (flushTimer) clearTimeout(flushTimer);
  void flush().then((ok) => {
    if (!ok) void chrome.storage.session.remove([...tabs.keys()].map((tabId) => `net:${tabId}`));
  });
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details): undefined => {
    const entry = entryFor(details);
    if (!entry) return;
    entry.requestHeaders = headers(details.requestHeaders);
    changed(details.tabId, entry);
  },
  filter,
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details): undefined => {
    const entry = entryFor(details);
    if (!entry) return;
    entry.statusCode = details.statusCode;
    entry.statusLine = details.statusLine;
    entry.responseHeaders = headers(details.responseHeaders);
    changed(details.tabId, entry);
  },
  filter,
  ['responseHeaders', 'extraHeaders'],
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const entry = entryFor(details);
    if (!entry) return;
    entry.endTime = details.timeStamp;
    entry.statusCode = details.statusCode;
    entry.statusLine = details.statusLine;
    entry.fromCache = details.fromCache;
    entry.ip = details.ip;
    markDirty(details.tabId);
  },
  filter,
);

chrome.webRequest.onErrorOccurred.addListener((details) => {
  // The browser shows its error page now; an aborted navigation (a download, a stop) keeps the current page.
  if (details.type === 'main_frame' && details.error !== 'net::ERR_ABORTED') pages?.blank(details.tabId, Math.round(details.timeStamp));
  const entry = entryFor(details);
  if (!entry) return;
  entry.endTime = details.timeStamp;
  entry.error = details.error;
  changed(details.tabId, entry);
}, filter);

function headers(list: chrome.webRequest.HttpHeader[] | undefined): Header[] | undefined {
  return list?.map((header) => ({ name: header.name, value: header.value ?? '[binary]' }));
}

function requestBodyText(body: chrome.webRequest.OnBeforeRequestDetails['requestBody'] | null): string | undefined {
  if (!body) return undefined;
  if (body.formData) {
    // The form is built incrementally so a huge field cannot pass the limit.
    const fields: string[] = [];
    let length = 0;
    for (const [key, values] of Object.entries(body.formData)) {
      for (const value of values) {
        const field = `${encodeURIComponent(key)}=${encodeURIComponent(String(value).slice(0, MAX_REQUEST_BODY + 1))}`;
        length += field.length + 1;
        if (length > MAX_REQUEST_BODY) return BODY_TRUNCATED;
        fields.push(field);
      }
    }
    return fields.join('&');
  }
  if (body.raw && body.raw.length > 1) return body.raw.some((part) => part.file) ? '[file upload]' : BODY_TRUNCATED;
  const bytes = body.raw?.find((part) => part.bytes)?.bytes;
  if (!bytes) return body.raw?.length ? '[file upload]' : undefined;
  // A truncated body cannot be redacted reliably, so only a marker is sent.
  if (bytes.byteLength > MAX_REQUEST_BODY) return BODY_TRUNCATED;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return '[binary body]';
  }
}

// ---------- capture ----------

export interface CaptureTarget {
  windowBounds?: Rect;
  windowTitle?: string;
  tabId?: number;
}

/** Target tab; an incognito tab is rejected, never replaced by another. */
async function findTab(input: unknown): Promise<chrome.tabs.Tab | undefined> {
  const tab = await pickTab(input);
  return tab?.incognito ? undefined : tab;
}

async function pickTab(input: unknown): Promise<chrome.tabs.Tab | undefined> {
  let target = parseTarget(input);
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal', 'popup', 'app'] });
  const activeTab = (window: chrome.windows.Window) => window.tabs?.find((tab) => tab.active);

  // A direct tabId applies only to an active tab of a window, otherwise the target is ignored.
  if (target?.tabId !== undefined) {
    const tab = windows.map(activeTab).find((candidate) => candidate?.id === target?.tabId);
    if (tab) return tab;
    target = undefined;
  }

  // Several windows may share the bounds or the title; ambiguity decides the window title, then the last focused window.
  const titled = (window: chrome.windows.Window, title: string) => {
    const tab = activeTab(window);
    return !!tab?.title && (title === tab.title || title.startsWith(tab.title));
  };
  const decide = async (candidates: chrome.windows.Window[]): Promise<chrome.tabs.Tab | undefined | null> => {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return activeTab(candidates[0]);
    const byTitle = target?.windowTitle ? candidates.filter((window) => titled(window, target!.windowTitle!)) : [];
    if (byTitle.length === 1) return activeTab(byTitle[0]);
    const pool = byTitle.length > 1 ? byTitle : candidates;
    const last = await chrome.windows.getLastFocused().catch(() => undefined);
    const focused = pool.find((window) => window.id !== undefined && window.id === last?.id);
    // Without a clear winner no context is attached rather than one from another window.
    return focused ? activeTab(focused) : undefined;
  };

  if (target?.windowBounds) {
    const bounds = target.windowBounds;
    const matches = windows.filter(
      (window) =>
        Math.abs((window.left ?? 0) - bounds.x) <= WINDOW_TOLERANCE &&
        Math.abs((window.top ?? 0) - bounds.y) <= WINDOW_TOLERANCE &&
        Math.abs((window.width ?? 0) - bounds.width) <= WINDOW_TOLERANCE &&
        Math.abs((window.height ?? 0) - bounds.height) <= WINDOW_TOLERANCE,
    );
    const picked = await decide(matches);
    if (picked !== null) return picked;
  }
  if (target?.windowTitle) {
    const title = target.windowTitle;
    const picked = await decide(windows.filter((window) => titled(window, title)));
    if (picked !== null) return picked;
  }
  const focused = windows.find((window) => window.focused) ?? windows[0];
  return focused ? activeTab(focused) : undefined;
}

function parseTarget(input: unknown): CaptureTarget | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  const target: CaptureTarget = {};
  const bounds = raw.windowBounds as Record<string, unknown> | undefined;
  if (bounds && typeof bounds === 'object' && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key]))) {
    target.windowBounds = { x: bounds.x as number, y: bounds.y as number, width: bounds.width as number, height: bounds.height as number };
  }
  if (typeof raw.windowTitle === 'string') target.windowTitle = raw.windowTitle;
  if (raw.tabId !== undefined) {
    // An invalid tabId drops the whole target, like an inactive tab.
    if (!Number.isInteger(raw.tabId)) return undefined;
    target.tabId = raw.tabId as number;
  }
  return target;
}

async function capture(policyInput: unknown, target?: unknown, recording?: RecordingRef): Promise<CaptureBundle> {
  const recorded = recording && pages?.id === recording.id ? pages : undefined;
  if (recorded) dropPages();
  await ready;
  if (!isRecording(state)) throw new CaptureError('disabled', disabledMessage());
  const policy = normalizePolicy(policyInput, state);
  // Without a known page (unknown id, only pages the extension cannot read) the answer is the same as for a screenshot.
  const seen = recording && recorded?.finish(recording.startedAt, recording.durationMs);
  const last = seen?.last;
  if (recording && recorded && seen && last) {
    return fitting({
      page: { url: last.url, title: last.title, userAgent: navigator.userAgent, language: navigator.language, geometry: recorded.geometry },
      entries: seen.entries,
      network: seen.network,
      video: { recording: { startedAt: recording.startedAt, durationMs: recording.durationMs }, pages: seen.pages, dropped: seen.dropped },
      policy,
      extensionVersion,
    });
  }
  const tab = await findTab(target);
  if (tab?.id === undefined) throw new CaptureError('no-tab', 'No browser tab found.');

  const since = Date.now() - policy.windowMs;
  const request: CollectRequest = {
    type: 'collect',
    since,
    includeElements: policy.includeElements,
    includeElementText: policy.includeElementText,
  };
  const collected = (await chrome.tabs.sendMessage(tab.id, request, { frameId: 0 }).catch(() => undefined)) as CollectResponse | undefined;

  const buffered = tabs.get(tab.id);
  buffered?.buffer.prune();
  // Requests of previous pages in the tab are left out; the cut is this page's document request.
  const recent = buffered?.buffer.since(since) ?? [];
  const start = networkStart(recent, collected?.documentStart, collected?.restored === true);
  const network = recent.filter((entry) => entry.startTime >= start).map(({ time: _time, ...entry }) => entry);
  return fitting({
    page: collected?.page ?? {
      url: tab.url ?? '',
      title: tab.title ?? '',
      userAgent: navigator.userAgent,
      language: navigator.language,
      geometry: fallbackGeometry(tab),
    },
    entries: collected?.entries ?? [],
    elements: collected?.elements,
    network,
    policy,
    extensionVersion,
  });
}

function fitting(input: BundleInput): CaptureBundle {
  const bundle = buildFittingBundle(input);
  if (!bundle) throw new CaptureError('too-large', `Context does not fit into ${MAX_BUNDLE_BYTES} bytes.`);
  return bundle;
}

// Before the first-run notice is confirmed the user must confirm it, not look for a switch.
function disabledMessage(): string {
  return disclosureSeen === true ? 'Recording is turned off in the extension.' : 'Confirm the notice in the extension window to start recording.';
}

function fallbackGeometry(tab: chrome.tabs.Tab) {
  return {
    screenX: 0,
    screenY: 0,
    outerWidth: tab.width ?? 0,
    outerHeight: tab.height ?? 0,
    innerWidth: tab.width ?? 0,
    innerHeight: tab.height ?? 0,
    devicePixelRatio: 0,
    scrollX: 0,
    scrollY: 0,
  };
}

class CaptureError extends Error {
  code: CaptureErrorCode;
  constructor(code: CaptureErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

// ---------- element track (record.*) ----------

interface TrackRecording {
  id: string;
  tabId: number;
  /** Tabs whose document joined, with its last segment; such a document keeps its keys when its tab is active again. */
  joined: Map<number, number>;
  /** trackTime() when record.start arrived; frames count from it. */
  startedAt: number;
  intervalMs: number;
  includeText: boolean;
  store: TrackStore;
  /** The tab was closed; nothing more is taken. */
  ended: boolean;
}

let track: TrackRecording | undefined;
// Each record.start gets a number; a start that waited while a newer one came is abandoned.
let trackGeneration = 0;

/** Discards the running track without a reply (new start, lost connection, recording switched off). */
function dropTrack(): void {
  if (!track) return;
  const tabIds = new Set([track.tabId, ...track.joined.keys()]);
  track = undefined;
  for (const tabId of tabIds) void chrome.tabs.sendMessage(tabId, { type: 'record-stop' }, { frameId: 0 }).catch(() => undefined);
  void chrome.storage.local.remove(TRACK_FLAG);
}

/** A closed tab ends the track; record.stop still returns what was recorded. */
function endTrack(): void {
  if (!track) return;
  track.ended = true;
  void chrome.storage.local.remove(TRACK_FLAG);
}

/** Starts a track of the target window's active tab; throws CaptureError like capture. */
async function startTrack(message: Extract<HostToExtension, { type: 'record.start' }>, startedAt: number, isCurrent: () => boolean): Promise<void> {
  const generation = ++trackGeneration;
  dropTrack();
  await ready;
  if (!isRecording(state)) throw new CaptureError('disabled', disabledMessage());
  const policy = normalizePolicy(message.policy, state);
  if (!policy.includeElements) throw new CaptureError('disabled', 'Elements are turned off in the capture policy.');
  const tab = await findTab(message.target);
  if (tab?.id === undefined) throw new CaptureError('no-tab', 'No browser tab found.');
  if (generation !== trackGeneration || !isCurrent() || !isRecording(state)) return;
  track = {
    id: message.id, tabId: tab.id, joined: new Map(), startedAt, intervalMs: message.intervalMs,
    includeText: policy.includeElementText, store: new TrackStore(message.intervalMs, policy.includeElementText), ended: false,
  };
  await chrome.storage.local.set({ [TRACK_FLAG]: true });
  void chrome.tabs.sendMessage(tab.id, { type: 'record-start' }, { frameId: 0 }).catch(() => undefined);
}

// The track follows the active tab of the window holding the tracked tab; the previous tab's segment ends hidden.
// The previous document keeps running (hidden), so it keeps its keys when its tab is active again.
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const current = track;
  if (!current || current.ended || tabId === current.tabId) return;
  const previous = await chrome.tabs.get(current.tabId).catch(() => undefined);
  if (track !== current || current.ended) return;
  // Closing the tracked tab may activate the next one before onRemoved arrives.
  if (!previous) return endTrack();
  if (previous.windowId !== windowId) return;
  current.store.hide(trackTime(current.startedAt));
  current.tabId = tabId;
  void chrome.tabs.sendMessage(tabId, { type: 'record-start' }, { frameId: 0 }).catch(() => undefined);
});

// Content scripts of the tracked tab join (a new document gets a new segment) and send frames; other senders get nothing.
chrome.runtime.onMessage.addListener((message: TrackJoinRequest | TrackFrameMessage, sender, respond) => {
  if (message?.type !== 'record-join' && message?.type !== 'record-frame') return false;
  const current = track;
  const tabId = sender.tab?.id ?? -1;
  const live = !!current && !current.ended && sender.id === chrome.runtime.id && sender.frameId === 0;
  if (message.type === 'record-join') {
    if (!live || tabId !== current.tabId) {
      respond(undefined);
      return false;
    }
    const { segment, nextKey } = current.store.startSegment(message.resume === true ? current.joined.get(tabId) : undefined);
    current.joined.set(tabId, segment);
    respond({ segment, nextKey, startedAt: current.startedAt, intervalMs: current.intervalMs, includeText: current.includeText });
    return false;
  }
  let ok = false;
  if (live && tabId === current.tabId) ok = current.store.add(message.segment, message.frame, message.elements);
  else if (live && current.joined.get(tabId) === message.segment) {
    // A joined document waiting in the background (or for its resume answer) keeps running; nothing of it is taken.
    // A frame that describes new keys is refused, so that page rejoins with fresh keys instead of reusing unstored ones.
    ok = !message.elements || typeof message.elements !== 'object' || Object.keys(message.elements).length === 0;
  }
  respond({ ok } satisfies TrackFrameReply);
  return false;
});

// ---------- pages of a video (pages.*) ----------

let pages: PageRecording | undefined;
// As trackGeneration: a pages.start that waited while a newer one or a stop came is abandoned.
let pagesGeneration = 0;

/** Discards the running recording without a reply. */
function dropPages(): void {
  pagesGeneration++;
  if (!pages) return;
  pages = undefined;
  void chrome.storage.local.remove(PAGES_FLAG);
}

/** Starts recording the pages of the target window; without a readable window the later capture answers as for a screenshot. */
async function startPages(message: Extract<HostToExtension, { type: 'pages.start' }>): Promise<void> {
  const startedAt = Date.now();
  dropPages();
  const generation = pagesGeneration;
  await ready;
  // Pages of a video wait for their own consent; the capture then answers as for a screenshot.
  const { disclosurePagesSeen } = await chrome.storage.local.get('disclosurePagesSeen');
  if (!isRecording(state) || disclosurePagesSeen !== true) return;
  const policy = normalizePolicy(message.policy, state);
  const tab = await findTab(message.target);
  const window = tab?.id === undefined ? undefined : await chrome.windows.get(tab.windowId).catch(() => undefined);
  if (tab?.id === undefined || !window || generation !== pagesGeneration || !isRecording(state)) return;
  const geometry = {
    screenX: window.left ?? 0, screenY: window.top ?? 0, outerWidth: window.width ?? 0, outerHeight: window.height ?? 0,
    innerWidth: 0, innerHeight: 0, devicePixelRatio: 0, scrollX: 0, scrollY: 0,
  };
  const recording = new PageRecording(message.id, tab.windowId, geometry, { console: policy.includeConsole, network: policy.includeNetwork });
  pages = recording;
  showTab(recording, tab.id, startedAt);
  // Open documents announce themselves on this flag, new ones when they load.
  await chrome.storage.local.set({ [PAGES_FLAG]: true });
  // Dropped while the flag was being written: it must not stay.
  if (!pages) await chrome.storage.local.remove(PAGES_FLAG);
}

function showTab(recording: PageRecording, tabId: number, time: number): void {
  recording.show(time, tabId);
  void chrome.tabs.get(tabId).then((tab) => {
    if (tab.status !== 'loading' && readablePage(tab.url)) recording.known(tabId, time, tab.url, tab.title ?? '');
  }).catch(() => undefined);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (pages?.windowId === windowId) showTab(pages, tabId, Date.now());
});

// A document reports itself (page-state); a page without a content script is only visible here.
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (pages && change.status === 'loading' && !readablePage(tab.url)) pages.blank(tabId, Date.now());
});

chrome.runtime.onMessage.addListener((message: PageStateMessage | PageEntryMessage, sender) => {
  if (message?.type !== 'page-state' && message?.type !== 'page-entry') return false;
  const tabId = sender.tab?.id;
  if (!pages || tabId === undefined || sender.id !== chrome.runtime.id || sender.frameId !== 0) return false;
  const document = sender.documentId ?? `frame:${tabId}`;
  if (message.type === 'page-entry') {
    const entry = sanitizePageEntry(message.entry);
    if (entry) pages.log(tabId, document, entry, tabId === pages.tabId);
    return false;
  }
  const { time, url, title, loaded } = message;
  if (!Number.isFinite(time) || typeof url !== 'string' || typeof title !== 'string' || !readablePage(url)) return false;
  const at = Math.min(Math.round(time), Date.now());
  if (loaded === true) pages.open(tabId, document, at, url, title);
  else pages.address(document, at, url, title);
  return false;
});

// ---------- native bridge ----------

let port: chrome.runtime.Port | undefined;
let connected = false;
let lastError: string | undefined;
// Which side to update after a hello with another protocol.
let protocolNotice: 'app' | 'extension' | undefined;
let retryDelay = 5_000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

function connect(): void {
  if (port || retryTimer) return;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (error) {
    lastError = String(error);
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener((message: unknown) => void handleHost(message));
  port.onDisconnect.addListener(() => {
    lastError = chrome.runtime.lastError?.message ?? 'disconnected';
    port = undefined;
    connected = false;
    // The next hello decides again; a missing host must not keep an old update notice.
    protocolNotice = undefined;
    // Without the host nobody can end a session and the app state is unknown; recording stops.
    void ready.then(() => resetHost(false, false));
    scheduleReconnect();
  });
  send(extensionHello(extensionVersion, navigator.userAgent));
}

function scheduleReconnect(): void {
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    connect();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 5 * 60_000);
}

function send(message: ExtensionToHost): void {
  port?.postMessage(message);
}

async function handleHost(input: unknown): Promise<void> {
  const message = parseHostMessage(input);
  if (!message) return;
  if (message.type === 'hello') {
    // Only a hello with the same protocol connects; another protocol is reported and nothing else is accepted.
    if (!hostCompatible(message.host)) {
      connected = false;
      lastError = protocolMismatch(message.host);
      protocolNotice = protocolUpdate(message.host);
      await ready;
      resetHost(false, false);
      return;
    }
    connected = true;
    lastError = undefined;
    protocolNotice = undefined;
    retryDelay = 5_000;
    // Every hello starts afresh: the app re-sends its open sessions after it, an offline hello leaves none.
    await ready;
    const { appRunning: running, features } = message.host;
    resetHost(running, running && features.includes('session'));
    return;
  }
  // Before a compatible hello the host is unknown; its other messages are ignored.
  if (!connected) return;
  switch (message.type) {
    case 'session.start':
    case 'session.end': {
      await ready;
      const id = message.session;
      if (id.length > 0 && id.length <= MAX_SESSION_ID_CHARS) setSession(id, message.type === 'session.start');
      return;
    }
    case 'ping':
      send(pong(message.id, settings.mode !== 'off', isRecording(state)));
      return;
    case 'capture.request': {
      // The reply goes only to the connection that asked, and only while it is still the compatible one.
      const asked = port;
      const reply = (answer: ExtensionToHost) => { if (port === asked && connected) send(answer); };
      try {
        reply(captureResult(message.id, await capture(message.policy, message.target, message.recording)));
      } catch (error) {
        const code = error instanceof CaptureError ? error.code : 'internal';
        reply(captureError(message.id, code, String((error as Error).message ?? error)));
      }
      return;
    }
    case 'pages.start':
      await startPages(message);
      return;
    case 'pages.stop':
      if (pages?.id === message.id) dropPages();
      // A start still looking for its window is abandoned.
      else if (!pages) pagesGeneration++;
      return;
    case 'record.start': {
      const startedAt = trackTime();
      const asked = port;
      try {
        await startTrack(message, startedAt, () => port === asked && connected);
      } catch (error) {
        const code = error instanceof CaptureError ? error.code : 'internal';
        if (port === asked && connected) send(recordError(message.id, code, String((error as Error).message ?? error)));
      }
      return;
    }
    case 'record.stop': {
      // A start still looking for its tab is abandoned.
      trackGeneration++;
      if (track?.id !== message.id) {
        send(recordError(message.id, 'disabled', 'No element recording with this id.'));
        return;
      }
      const { store } = track;
      dropTrack();
      send(recordResult(message.id, store.track));
    }
  }
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
// Prominent disclosure: a new install opens the notice in a tab; nothing is recorded until the user confirms it.
chrome.runtime.onInstalled.addListener((details) => {
  // An update from a version without the gate asks too: recording stopped until the notice is confirmed.
  if (details?.reason !== 'install' && details?.reason !== 'update') return;
  void chrome.storage.local.get(['disclosureSeen', 'disclosurePagesSeen']).then(({ disclosureSeen, disclosurePagesSeen }) => {
    if (disclosureSeen !== true || disclosurePagesSeen !== true) void chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
  });
});
connect();

// ---------- popup ----------

type PopupMessage =
  | { type: 'status' }
  | { type: 'export'; policy?: Partial<CapturePolicy>; target?: CaptureTarget }
  | { type: 'reconnect' };

chrome.runtime.onMessage.addListener((message: PopupMessage, sender, respond) => {
  // Only extension pages, never content scripts.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  if (message.type === 'status') {
    // The popup asks right after saving settings; read them from storage so the answer does not wait for onChanged.
    void chrome.storage.local.get(['settings', 'disclosureSeen']).then((stored) => {
      const recording = isRecording(recordingState(effectiveSettings(stored.settings, stored.disclosureSeen), hostState()));
      respond({ connected, lastError, protocolNotice, host: NATIVE_HOST, appRunning, hostSessions, sessionActive: sessions.size > 0, recording });
    });
    return true;
  }
  if (message.type === 'reconnect') {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = undefined;
    retryDelay = 5_000;
    port?.disconnect();
    port = undefined;
    // A local disconnect() fires no onDisconnect here: the new port starts unknown, like after a lost connection.
    connected = false;
    lastError = undefined;
    protocolNotice = undefined;
    void ready.then(() => resetHost(false, false));
    connect();
    respond({ ok: true });
    return false;
  }
  if (message.type === 'export') {
    capture(message.policy, message.target)
      .then((bundle) => respond({ ok: true, bundle }))
      .catch((error) => respond({ ok: false, error: String(error.message ?? error) }));
    return true;
  }
  return false;
});
