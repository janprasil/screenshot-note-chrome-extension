// Minimal fake chrome API for service worker and content script tests.
type Listener = { fn: (...args: any[]) => any; filter?: unknown; spec?: string[] };

export class FakeEvent {
  listeners: Listener[] = [];
  addListener(fn: (...args: any[]) => any, filter?: unknown, spec?: string[]): void {
    this.listeners.push({ fn, filter, spec });
  }
  removeListener(fn: (...args: any[]) => any): void {
    this.listeners = this.listeners.filter((listener) => listener.fn !== fn);
  }
  hasListener(fn: (...args: any[]) => any): boolean {
    return this.listeners.some((listener) => listener.fn === fn);
  }
  fire(...args: any[]): unknown[] {
    return this.listeners.map((listener) => listener.fn(...args));
  }
}

class FakeArea {
  data: Record<string, unknown> = {};
  private onChanged?: FakeEvent;
  private name?: string;
  constructor(onChanged?: FakeEvent, name?: string) {
    this.onChanged = onChanged;
    this.name = name;
  }
  async get(key: string | string[] | null): Promise<Record<string, unknown>> {
    if (key === null) return structuredClone(this.data);
    const keys = Array.isArray(key) ? key : [key];
    return Object.fromEntries(keys.filter((name) => name in this.data).map((name) => [name, structuredClone(this.data[name])]));
  }
  async set(items: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(items)) {
      const oldValue = this.data[key];
      this.data[key] = structuredClone(value);
      this.onChanged?.fire({ [key]: { oldValue, newValue: structuredClone(value) } }, this.name);
    }
  }
  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete this.data[key];
  }
  async clear(): Promise<void> {
    this.data = {};
  }
}

export interface FakeTab {
  id: number;
  windowId: number;
  active: boolean;
  url: string;
  title: string;
  status?: string;
}

export interface FakeWindow {
  id: number;
  focused: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  tabs: FakeTab[];
}

export interface FakeChromeOptions {
  settings?: Record<string, unknown>;
  session?: Record<string, unknown>;
  windows?: FakeWindow[];
  // Window ID that chrome.windows.getLastFocused returns; default the focused one.
  lastFocused?: number;
  // Content script reply to collect, by tab ID.
  collect?: (tabId: number) => unknown;
  // Content script reply to recorder-status, by tab ID.
  recorderStatus?: (tabId: number) => unknown;
  // Hello the simulated host sends after loading: a running app with sessions by default, false for none.
  hostHello?: Record<string, unknown> | false;
  // Host state a previous worker left in local storage.
  host?: Record<string, unknown>;
  // The user confirmed the first-run notice; true by default, false for a fresh install.
  disclosureSeen?: boolean;
  // The user confirmed the notice with the pages of a video; true by default.
  disclosurePagesSeen?: boolean;
}

export const RUNNING_APP = { type: 'hello', protocol: 1, app: { version: '4.8.0', running: true }, features: ['session'] };

export function installFakeChrome(options: FakeChromeOptions = {}) {
  const onChanged = new FakeEvent();
  const local = new FakeArea(onChanged, 'local');
  const session = new FakeArea();
  if (options.settings) local.data.settings = options.settings;
  if (options.host) local.data.host = options.host;
  if (options.disclosureSeen !== false) local.data.disclosureSeen = true;
  if (options.disclosureSeen !== false && options.disclosurePagesSeen !== false) local.data.disclosurePagesSeen = true;
  if (options.session) session.data = structuredClone(options.session);
  const windows = options.windows ?? [
    { id: 1, focused: true, left: 0, top: 0, width: 1200, height: 800, tabs: [{ id: 1, windowId: 1, active: true, url: 'https://app.example.com/', title: 'App' }] },
  ];
  const sent: any[] = [];
  const port = {
    onMessage: new FakeEvent(),
    onDisconnect: new FakeEvent(),
    postMessage: (message: unknown) => sent.push(structuredClone(message)),
    disconnect: () => {},
  };
  const allTabs = () => windows.flatMap((window) => window.tabs);
  const chrome = {
    runtime: {
      id: 'ext',
      lastError: undefined,
      getManifest: () => ({ version: '0.1.0' }),
      getURL: (path: string) => `chrome-extension://ext/${path}`,
      connectNative: () => port,
      onStartup: new FakeEvent(),
      onInstalled: new FakeEvent(),
      onMessage: new FakeEvent(),
    },
    storage: { local, session, onChanged },
    tabs: {
      get: async (id: number) => {
        const tab = allTabs().find((candidate) => candidate.id === id);
        if (!tab) throw new Error('No tab');
        return structuredClone(tab);
      },
      // Every message to a tab, in order.
      messages: [] as Array<{ tabId: number; message: any }>,
      async sendMessage(tabId: number, message: any) {
        this.messages.push({ tabId, message: structuredClone(message) });
        return message?.type === 'recorder-status' ? options.recorderStatus?.(tabId) : options.collect?.(tabId);
      },
      query: async () => structuredClone(allTabs()),
      onRemoved: new FakeEvent(),
      onActivated: new FakeEvent(),
      onUpdated: new FakeEvent(),
      created: [] as any[],
      async create(properties: any) {
        this.created.push(properties);
        return { id: 99, ...properties };
      },
    },
    scripting: {
      registered: [] as any[],
      injected: [] as any[],
      async getRegisteredContentScripts({ ids }: { ids: string[] }) {
        return this.registered.filter((script: any) => ids.includes(script.id));
      },
      async registerContentScripts(scripts: any[]) {
        this.registered.push(...scripts);
      },
      async unregisterContentScripts({ ids }: { ids: string[] }) {
        this.registered = this.registered.filter((script: any) => !ids.includes(script.id));
      },
      async executeScript(injection: any) {
        this.injected.push(injection);
        return [];
      },
    },
    windows: {
      get: async (id: number) => {
        const window = windows.find((candidate) => candidate.id === id);
        if (!window) throw new Error('No window');
        return structuredClone(window);
      },
      getAll: async () => structuredClone(windows),
      getLastFocused: async () => structuredClone(options.lastFocused !== undefined ? windows.find((window) => window.id === options.lastFocused) ?? { id: options.lastFocused } : windows.find((window) => window.focused) ?? windows[0]),
    },
    webRequest: {
      onBeforeRequest: new FakeEvent(),
      onBeforeSendHeaders: new FakeEvent(),
      onHeadersReceived: new FakeEvent(),
      onCompleted: new FakeEvent(),
      onErrorOccurred: new FakeEvent(),
    },
  };
  (globalThis as any).chrome = chrome;
  return { chrome, port, sent, local, session, windows };
}

let instance = 0;

/** Loads background.ts as a fresh module instance over a fresh fake chrome. */
export async function loadBackground(options: FakeChromeOptions = {}) {
  const fake = installFakeChrome(options);
  await import(`../src/background.ts?instance=${++instance}`);
  const hello = options.hostHello === undefined ? RUNNING_APP : options.hostHello;
  if (hello) fake.port.onMessage.fire(hello);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const request = async (message: Record<string, unknown>) => {
    const id = String(message.id);
    fake.port.onMessage.fire(message);
    for (let attempt = 0; attempt < 500; attempt++) {
      const reply = fake.sent.find((item) => item.id === id);
      if (reply) return reply;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`No reply to ${id}`);
  };
  return { ...fake, request };
}

let contentInstance = 0;

/** In-memory MessagePort; a real Node port keeps the event loop alive and tests would hang. */
class FakePort {
  other?: FakePort;
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  postMessage(data: unknown): void {
    const target = this.other;
    const copy = structuredClone(data);
    setTimeout(() => {
      if (!this.closed && target && !target.closed) target.onmessage?.({ data: copy });
    }, 0);
  }
  close(): void {
    this.closed = true;
  }
}

export class FakeMessageChannel {
  port1 = new FakePort();
  port2 = new FakePort();
  constructor() {
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

/** Loads content.ts with a minimal document and window. */
export async function loadContent(settings: Record<string, unknown> = { recordBodies: false, bufferMs: 300_000 }, options: { mainFirst?: boolean; early?: unknown[]; settingsDelayMs?: number; host?: Record<string, unknown>; disclosureSeen?: boolean } = {}) {
  const fake = installFakeChrome({ settings, disclosureSeen: options.disclosureSeen });
  // The background reports the app state through local storage; a running app by default.
  fake.local.data.host = options.host ?? { appRunning: true, sessionActive: false };
  if (options.settingsDelayMs) {
    const get = fake.local.get.bind(fake.local);
    fake.local.get = async (keys) => { await new Promise((resolve) => setTimeout(resolve, options.settingsDelayMs)); return get(keys); };
  }
  const document = new EventTarget() as EventTarget & { title: string };
  document.title = 'Page';
  const window = Object.assign(new EventTarget(), { screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 800, innerWidth: 1200, innerHeight: 700, devicePixelRatio: 2, scrollX: 0, scrollY: 0 }) as any;
  window.top = window;
  // Window messages are delivered asynchronously, as in the browser.
  window.postMessage = (data: unknown, _origin: string, transfer: MessagePort[] = []) => {
    setTimeout(() => window.dispatchEvent(Object.assign(new Event('message'), { data, source: window, ports: transfer })), 0);
  };
  Object.assign(globalThis, { document, window, location: { href: 'https://app.example.com/' }, MessageChannel: FakeMessageChannel });
  // Simulated MAIN script: takes the port from the handshake and confirms it.
  let mainPort: FakePort | undefined;
  const config: any[] = [];
  window.addEventListener('message', (event: any) => {
    if (mainPort || event.data?.type !== 'screenshot-note:hello' || !event.ports[0]) return;
    mainPort = event.ports[0] as FakePort;
    mainPort.onmessage = (message) => config.push(message.data);
    mainPort.postMessage({ type: 'screenshot-note:ack' });
    // Entries the page produced before the handshake.
    for (const entry of options.early ?? []) mainPort.postMessage(JSON.stringify(entry));
  });
  // The MAIN script announces ready before the content script sends hello; both messages are in flight.
  if (options.mainFirst) window.postMessage({ type: 'screenshot-note:ready' }, '*');
  await import(`../src/content.ts?instance=${++contentInstance}`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const emit = (entry: unknown) => mainPort!.postMessage(JSON.stringify(entry));
  // Port messages are asynchronous; collect waits for their delivery.
  const collect = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Promise<any>((resolve) => {
      fake.chrome.runtime.onMessage.fire({ type: 'collect', since: 0, includeElements: false, includeElementText: false }, {}, resolve);
    });
  };
  const status = () => new Promise<any>((resolve) => fake.chrome.runtime.onMessage.fire({ type: 'recorder-status' }, {}, resolve));
  return { ...fake, emit, collect, status, config, window, document };
}
