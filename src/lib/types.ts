// Shared data shapes for the extension and the native bridge protocol.

export type ConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace';

export interface ConsoleEntry {
  kind: 'console';
  time: number;
  level: ConsoleLevel;
  args: string[];
  stack?: string;
  url: string;
}

export interface ErrorEntry {
  kind: 'error';
  time: number;
  message: string;
  source?: string;
  line?: number;
  column?: number;
  stack?: string;
  unhandledRejection: boolean;
  url: string;
}

export interface PageRequestEntry {
  kind: 'request';
  time: number;
  api: 'fetch' | 'xhr';
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  requestBody?: string;
  responseBody?: string;
  responseType?: string;
  error?: string;
  truncated?: boolean;
}

export type PageEntry = ConsoleEntry | ErrorEntry | PageRequestEntry;

export interface Header {
  name: string;
  value: string;
}

export interface NetworkEntry {
  requestId: string;
  tabId: number;
  url: string;
  method: string;
  type: string;
  initiator?: string;
  startTime: number;
  endTime?: number;
  statusCode?: number;
  statusLine?: string;
  requestHeaders?: Header[];
  responseHeaders?: Header[];
  requestBody?: string;
  fromCache?: boolean;
  ip?: string;
  error?: string;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementInfo {
  selector: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  rect: Rect;
  depth: number;
}

/** Viewport geometry needed to map CSS pixels onto the screenshot. */
export interface PageGeometry {
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
  scrollX: number;
  scrollY: number;
  visualViewport?: { offsetLeft: number; offsetTop: number; scale: number; width: number; height: number };
}

export interface PageInfo {
  url: string;
  title: string;
  userAgent: string;
  language: string;
  geometry: PageGeometry;
}

/** What the Mac app asks for at capture time. One global setting of the app, not of a folder. */
export interface CapturePolicy {
  includeConsole: boolean;
  includeNetwork: boolean;
  includeBodies: boolean;
  includeElements: boolean;
  includeElementText: boolean;
  redactCookies: boolean;
  redactAuthHeaders: boolean;
  redactHeaders: string[];
  redactQueryParams: string[];
  redactBodyKeys: string[];
  maxBodyBytes: number;
  windowMs: number;
}

export interface CaptureSummary {
  consoleErrors: number;
  consoleWarnings: number;
  uncaughtErrors: number;
  failedRequests: { method: string; url: string; status?: number; error?: string }[];
  requestCount: number;
}

/** A page seen in a video (ADR 0013); `visible` are spans [from, to) in milliseconds of the video. */
export interface RecordedPage {
  id: string;
  url: string;
  title: string;
  visible: [number, number][];
}

export type PageSummary = Omit<CaptureSummary, 'failedRequests'> & { failedCount: number };

export interface CaptureBundle {
  format: 'screenshot-note-context';
  version: 1;
  capturedAt: string;
  extensionVersion: string;
  page: PageInfo;
  policy: CapturePolicy;
  /** Only for a video with known pages, always both: first frame (epoch ms), length and the pages in order of appearance. */
  recording?: { startedAt: number; durationMs: number };
  pages?: (RecordedPage & { summary: PageSummary })[];
  summary: CaptureSummary;
  console: ((ConsoleEntry | ErrorEntry) & { pageref?: string })[];
  har?: unknown;
  elements?: ElementInfo[];
  /** Only for a bundle reduced for size: whether bodies were dropped and how many entries. */
  trimmed?: { bodies: boolean; network: number; console: number; elements: number; largeBodies?: number; pages?: number };
}

/** app: while the Mac app runs; session: only while the app reports an open session; off: never. */
export type RecordingMode = 'app' | 'session' | 'off';

export interface RecorderSettings {
  recordBodies: boolean;
  bufferMs: number;
  mode: RecordingMode;
  recordConsole: boolean;
  recordNetwork: boolean;
}

/** What the Mac app reported through the native host. */
export interface HostState {
  appRunning: boolean;
  sessionActive: boolean;
}

/** What is recorded right now, derived from the settings and the host state. */
export interface RecordingState {
  console: boolean;
  network: boolean;
  bodies: boolean;
}
