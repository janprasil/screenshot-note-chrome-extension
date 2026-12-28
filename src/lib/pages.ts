// Pages seen in the recorded window during a video (pages.*, ADR 0013). The worker only collects timestamped events;
// which page an entry belongs to is decided at the end, so the order in which messages arrive does not matter.
import { pairPageRequests } from './har.ts';
import { documentRequest } from './network-start.ts';
import { MAX_URL_LENGTH, entrySize } from './page-entry.ts';
import { RingBuffer } from './ring-buffer.ts';
import type { NetworkEntry, PageEntry, PageGeometry, PageRequestEntry, RecordedPage, RecordingState } from './types.ts';

/** Key in local storage while a video is recorded: documents report their address and forward their entries. */
export const PAGES_FLAG = 'recordPages';
export const MAX_PAGES = 500;
/** Console and network of the whole recording, in characters; the oldest entries go first. */
export const MAX_RECORDING_CHARS = 32 * 1024 * 1024;
const MAX_TITLE_CHARS = 1_000;
// shortcut: address changes over this count in one recording extend the last known page; raise it if videos get longer than 10 minutes.
const MAX_EVENTS = 5_000;

type Request = NetworkEntry & { time: number };
type Item = { time: number; tabId: number; document?: string; log?: PageEntry; request?: Request };
type State = { t: number; key: string; url: string; title: string };
/** A document that became the tab's current one; without `document` the tab shows a page the extension cannot read. */
type Start = { t: number; document?: string; guessed?: boolean };
type Segment = { from: number; to: number; tabId: number; page: RecordedPage };

export interface RecordedPages {
  pages: RecordedPage[];
  /** The page open when the video ended; undefined without pages. */
  last?: RecordedPage;
  /** Pages over MAX_PAGES. */
  dropped: number;
  entries: (PageEntry & { pageref: string })[];
  network: (NetworkEntry & { pageref: string })[];
}

/** Same document and same key = same page. Only the path or a hash route makes a new page, not a parameter or an anchor. */
export function addressKey(url: string): string {
  try {
    const { protocol, host, pathname, hash } = new URL(url);
    return `${protocol}//${host}${pathname}${/^#[/!]/.test(hash) ? hash.split('?')[0] : ''}`;
  } catch {
    return url;
  }
}

/** Pages the extension can read; the Chrome Web Store is closed to extensions. */
export function readablePage(url: string | undefined): url is string {
  return !!url && /^(https?|file):/.test(url) && !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)([/?#]|$)/.test(url);
}

export class PageRecording {
  readonly id: string;
  readonly windowId: number;
  readonly geometry: PageGeometry;
  private sources: Pick<RecordingState, 'console' | 'network'>;
  private shows: { t: number; tabId?: number }[] = [];
  private starts = new Map<number, Start[]>();
  private states = new Map<string, State[]>();
  private events = 0;
  private items: RingBuffer<Item>;
  private byRequest = new Map<string, Item>();

  constructor(id: string, windowId: number, geometry: PageGeometry, sources: Pick<RecordingState, 'console' | 'network'>, maxChars = MAX_RECORDING_CHARS) {
    this.id = id;
    this.windowId = windowId;
    this.geometry = geometry;
    this.sources = sources;
    this.items = new RingBuffer<Item>(Infinity, Infinity, maxChars, ({ log, request }) => (log ? entrySize(log) : JSON.stringify(request).length),
      (item) => { if (item.request && this.byRequest.get(item.request.requestId) === item) this.byRequest.delete(item.request.requestId); });
  }

  /** The tab visible now. */
  get tabId(): number | undefined {
    return this.shows.at(-1)?.tabId;
  }

  /** Another tab of the window became visible; undefined when the visible one was closed. */
  show(t: number, tabId?: number): void {
    if (this.shows.length > 0 && this.tabId === tabId) return;
    if (this.events++ < MAX_EVENTS) this.shows.push({ t, tabId });
  }

  /** A document loaded in the tab, or was restored from the back/forward cache. */
  open(tabId: number, document: string, t: number, url: string, title: string): void {
    this.start(tabId, { t, document });
    this.address(document, t, url, title);
  }

  /** The tab shows something the extension cannot read. */
  blank(tabId: number, t: number): void {
    this.start(tabId, { t });
  }

  /**
   * Address of a tab that became visible, for a tab without a content script (opened before the extension was installed).
   * It counts only until something else is known about the tab.
   */
  // shortcut: address changes without a load are not seen in such a tab until it is reloaded.
  known(tabId: number, t: number, url: string, title: string): void {
    const document = `tab:${tabId}`;
    if (!this.states.has(document)) this.start(tabId, { t, document, guessed: true });
    this.address(document, t, url, title);
  }

  private startsOf(tabId: number): Start[] {
    const list = this.starts.get(tabId) ?? [], certain = list.findIndex(({ guessed }) => !guessed);
    return certain === -1 ? list : list.filter(({ guessed }, i) => !guessed || i < certain);
  }

  private start(tabId: number, start: Start): void {
    const list = this.starts.get(tabId) ?? [];
    if (list.some((other) => other.t === start.t && other.document === start.document) || this.events++ >= MAX_EVENTS) return;
    list.push(start);
    this.starts.set(tabId, list.sort((a, b) => a.t - b.t));
  }

  /** The document's address or title changed. */
  address(document: string, t: number, rawUrl: string, rawTitle: string): void {
    const url = rawUrl.slice(0, MAX_URL_LENGTH), title = rawTitle.slice(0, MAX_TITLE_CHARS), key = addressKey(url);
    const list = this.states.get(document) ?? [];
    const last = list.at(-1);
    if (last && (last.key === key || this.events++ >= MAX_EVENTS)) {
      if (last.key === key) Object.assign(last, { url, title });
      return;
    }
    list.push({ t, key, url, title });
    this.states.set(document, list);
  }

  log(tabId: number, document: string, entry: PageEntry, active: boolean): void {
    if (!(entry.kind === 'request' ? this.sources.network : this.sources.console)) return;
    // Background tabs must not push entries of the visible one out of the limit.
    if (!active && this.tabAt(entry.time) !== tabId) return;
    this.items.push({ time: entry.time, tabId, document, log: entry });
  }

  request(entry: Request, document?: string): void {
    // A document request may start before its tab becomes visible.
    if (!this.sources.network || (entry.tabId !== this.tabId && entry.type !== 'main_frame')) return;
    const item = { time: entry.time, tabId: entry.tabId, document, request: entry };
    // First, so an item the buffer rejects or drops is forgotten here too.
    this.byRequest.set(entry.requestId, item);
    this.items.push(item);
  }

  /** The recording outlives the tab buffer, so later events of a request are looked up here too. */
  find(requestId: string): Request | undefined {
    return this.byRequest.get(requestId)?.request;
  }

  changed(entry: Request): void {
    const item = this.byRequest.get(entry.requestId);
    if (item?.request === entry) this.items.resize(item);
  }

  /** A source or bodies switched off during the recording are deleted right away. */
  restrict(state: RecordingState): void {
    this.sources = { console: this.sources.console && state.console, network: this.sources.network && state.network };
    if (!this.sources.network) this.byRequest.clear();
    const items = this.items.toArray().filter(({ log, request }) => (request || log?.kind === 'request' ? this.sources.network : this.sources.console));
    if (!state.bodies) for (const { log, request } of items) {
      if (request) delete request.requestBody;
      if (log?.kind === 'request') {
        delete log.requestBody;
        delete log.responseBody;
      }
    }
    // Measured again without the bodies.
    this.items.replace(items);
  }

  private tabAt(time: number): number | undefined {
    for (let i = this.shows.length - 1; i >= 0; i--) if (this.shows[i].t <= time) return this.shows[i].tabId;
    return undefined;
  }

  /** Pages of the video [startedAt, startedAt + durationMs) with their entries; what no visible page owns is left out. */
  finish(startedAt: number, durationMs: number): RecordedPages {
    const { segments, pages: seen } = this.segments(startedAt, startedAt + durationMs);
    const pages = seen.slice(0, MAX_PAGES), kept = new Set(pages);
    const pageAt = (tabId: number, time: number): RecordedPage | undefined => {
      let low = 0, high = segments.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (segments[middle].to <= time) low = middle + 1;
        else high = middle;
      }
      const found = segments[low];
      return found && found.from <= time && found.tabId === tabId && kept.has(found.page) ? found.page : undefined;
    };
    const firstStart = new Map<string, number>();
    for (const tabId of this.starts.keys()) for (const { t, document } of this.startsOf(tabId)) if (document && !firstStart.has(document)) firstStart.set(document, t);
    // Entries of a document from before its content script started belong to it, not to the previous page.
    const inDocument = (time: number, document?: string) => Math.max(time, firstStart.get(document ?? '') ?? 0);
    const items = this.items.toArray();
    const loads = this.loads(items.flatMap(({ request }) => (request ? [request] : [])));

    const entries: RecordedPages['entries'] = [], network: RecordedPages['network'] = [];
    for (const { tabId, document, log, request } of items) {
      if (log && log.time >= startedAt) {
        const page = pageAt(tabId, inDocument(log.time, document));
        if (page) entries.push({ ...log, pageref: page.id });
      }
      if (request && request.startTime >= startedAt && request.startTime < startedAt + durationMs) {
        const { time: _time, ...entry } = request;
        const page = pageAt(tabId, loads.get(entry.requestId) ?? inDocument(entry.startTime, document)) ?? pageAt(tabId, entry.startTime);
        if (page) network.push({ ...entry, pageref: page.id });
      }
    }
    // Messages of two tabs arrive in any order.
    entries.sort((a, b) => a.time - b.time);
    // The page knows better than webRequest when it made the request; an address may change right after it.
    const requests = entries.filter((entry): entry is PageRequestEntry & { pageref: string } => entry.kind === 'request');
    for (const [entry, own] of pairPageRequests(network, requests)) (entry as { pageref?: string }).pageref = (own as { pageref?: string }).pageref;
    const last = segments.filter(({ page }) => kept.has(page)).at(-1)?.page;
    return { pages, last, dropped: seen.length - pages.length, entries, network };
  }

  private segments(startedAt: number, end: number): { segments: Segment[]; pages: RecordedPage[] } {
    const segments: Segment[] = [], pages = new Map<string, RecordedPage>();
    this.shows.forEach(({ t, tabId }, i) => {
      if (tabId === undefined) return;
      const from = Math.max(t, startedAt), to = Math.min(this.shows[i + 1]?.t ?? end, end);
      const starts = this.startsOf(tabId);
      starts.forEach((start, j) => {
        const { document } = start;
        if (document === undefined) return;
        const states = this.states.get(document) ?? [];
        states.forEach((state, k) => {
          const a = Math.max(from, start.t, k === 0 ? 0 : state.t), b = Math.min(to, starts[j + 1]?.t ?? end, states[k + 1]?.t ?? end);
          if (a >= b) return;
          const key = `${document}\n${state.key}`;
          const page = pages.get(key) ?? { id: `page_${pages.size + 1}`, url: '', title: '', visible: [] };
          pages.set(key, page);
          Object.assign(page, { url: state.url, title: state.title });
          const last = page.visible.at(-1);
          if (last && last[1] === a - startedAt) last[1] = b - startedAt;
          else page.visible.push([a - startedAt, b - startedAt]);
          segments.push({ from: a, to: b, tabId, page });
        });
      });
    });
    return { segments, pages: [...pages.values()] };
  }

  /** Request ID of each document request → when its document started. */
  private loads(requests: Request[]): Map<string, number> {
    const loads = new Map<string, number>();
    const byTab = new Map<number, Request[]>();
    for (const request of requests) if (request.type === 'main_frame') byTab.set(request.tabId, [...(byTab.get(request.tabId) ?? []), request]);
    for (const [tabId, documents] of byTab) {
      this.startsOf(tabId).forEach(({ t, document, guessed }, i, all) => {
        const loaded = document && !guessed ? documentRequest(documents, t) : undefined;
        if (loaded && loaded.startTime > (all[i - 1]?.t ?? 0)) loads.set(loaded.requestId, t);
      });
    }
    return loads;
  }
}
