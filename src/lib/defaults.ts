import type { CapturePolicy, HostState, RecorderSettings, RecordingState } from './types.ts';

export const PROTOCOL_VERSION = 1;
// scripts/build.mjs sets the host of the Mac app environment (SCREENSHOT_NOTE_ENV); tests and the Store build use production.
declare const __SN_NATIVE_HOST__: string | undefined;
export const NATIVE_HOST = typeof __SN_NATIVE_HOST__ === 'string' ? __SN_NATIVE_HOST__ : 'cz.janprasil.screenshotnote.bridge';

export const DOWNLOAD_URL = 'https://screenshotnote.com/download';

export const DEFAULT_SETTINGS: RecorderSettings = {
  recordBodies: false,
  bufferMs: 5 * 60_000,
  mode: 'app',
  recordConsole: true,
  recordNetwork: true,
};

/** Stored settings over the defaults; values of a wrong type fall back to the default. */
export function readSettings(stored: unknown): RecorderSettings {
  const raw = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>;
  const flag = (name: 'recordBodies' | 'recordConsole' | 'recordNetwork') => (typeof raw[name] === 'boolean' ? (raw[name] as boolean) : DEFAULT_SETTINGS[name]);
  return {
    recordBodies: flag('recordBodies'),
    recordConsole: flag('recordConsole'),
    recordNetwork: flag('recordNetwork'),
    bufferMs: typeof raw.bufferMs === 'number' && Number.isFinite(raw.bufferMs) && raw.bufferMs > 0 ? raw.bufferMs : DEFAULT_SETTINGS.bufferMs,
    mode: readMode(raw),
  };
}

// Settings from 0.1 had an `enabled` switch and no mode.
function readMode(raw: Record<string, unknown>): RecorderSettings['mode'] {
  if (raw.enabled === false) return 'off';
  if (raw.mode === 'session' || raw.mode === 'off' || raw.mode === 'app') return raw.mode;
  return 'app';
}

export const NO_HOST: HostState = { appRunning: false, sessionActive: false };

/**
 * Nothing is recorded while the Mac app is not running, in any mode.
 * Session mode records only while the host reports an open session, so a host that never sends
 * session messages means no recording, never recording all the time. Page fetch/XHR entries count as network.
 */
export function recordingState(settings: RecorderSettings, host: HostState): RecordingState {
  const active = host.appRunning && (settings.mode === 'app' || (settings.mode === 'session' && host.sessionActive));
  const network = active && settings.recordNetwork;
  return { console: active && settings.recordConsole, network, bodies: network && settings.recordBodies };
}

export const OFF: RecordingState = { console: false, network: false, bodies: false };

/** Anything at all is recorded. */
export function isRecording(state: RecordingState): boolean {
  return state.console || state.network;
}

/** Most session IDs the host may hold open at once. */
export const MAX_SESSIONS = 32;
/** Longest accepted session ID. */
export const MAX_SESSION_ID_CHARS = 200;

export const COOKIE_HEADERS = ['cookie', 'set-cookie'];

export const AUTH_HEADERS = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
];

/** Sensitive header or query parameter name, on top of the exact lists. */
export const SENSITIVE_NAME_PATTERN = /token|secret|key|auth|session|csrf|signature|credential|password|pass|pwd|otp|jwt|assertion|saml|verifier|oidc|principal|appcheck|dpop/i;

// Headers the pattern matches although their value is not sensitive.
export const BENIGN_HEADERS = ['keep-alive', 'access-control-allow-credentials', 'www-authenticate', 'proxy-authenticate'];

export const DEFAULT_POLICY: CapturePolicy = {
  includeConsole: true,
  includeNetwork: true,
  includeBodies: false,
  includeElements: true,
  includeElementText: true,
  redactCookies: true,
  redactAuthHeaders: true,
  redactHeaders: [],
  redactQueryParams: [
    'token', 'access_token', 'refresh_token', 'id_token', 'code', 'state',
    'key', 'api_key', 'apikey', 'password', 'secret', 'signature', 'sig', 'session', 'jwt', 'sid', 'phpsessid', 'ticket',
  ],
  redactBodyKeys: ['password', 'passwd', 'secret', 'token', 'access_token', 'refresh_token', 'authorization', 'api_key', 'apikey'],
  maxBodyBytes: 64 * 1024,
  windowMs: 2 * 60_000,
};

const MAX_LIST = 200;

/**
 * Policy from the host may only add redaction, never remove it.
 * Fields with a wrong type are ignored; console, network and bodies leave only while they are recorded.
 */
export function normalizePolicy(input: unknown, state: RecordingState): CapturePolicy {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const flag = (name: keyof CapturePolicy) => (typeof raw[name] === 'boolean' ? (raw[name] as boolean) : (DEFAULT_POLICY[name] as boolean));
  return {
    // A source switched off in the popup is never sent, whatever the host asks for.
    includeConsole: state.console && flag('includeConsole'),
    includeNetwork: state.network && flag('includeNetwork'),
    includeBodies: state.bodies && raw.includeBodies === true,
    includeElements: flag('includeElements'),
    includeElementText: flag('includeElementText'),
    redactCookies: true,
    redactAuthHeaders: true,
    redactHeaders: mergeNames(DEFAULT_POLICY.redactHeaders, raw.redactHeaders),
    redactQueryParams: mergeNames(DEFAULT_POLICY.redactQueryParams, raw.redactQueryParams),
    redactBodyKeys: mergeNames(DEFAULT_POLICY.redactBodyKeys, raw.redactBodyKeys),
    maxBodyBytes: clamp(raw.maxBodyBytes, DEFAULT_POLICY.maxBodyBytes, 0, 1024 * 1024),
    windowMs: clamp(raw.windowMs, DEFAULT_POLICY.windowMs, 1_000, 10 * 60_000),
  };
}

function mergeNames(defaults: string[], extra: unknown): string[] {
  const names = [...defaults];
  if (!Array.isArray(extra)) return names;
  for (const name of extra.slice(0, MAX_LIST)) {
    if (typeof name === 'string' && name.length > 0 && name.length <= 200 && !names.includes(name)) names.push(name);
  }
  return names;
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
