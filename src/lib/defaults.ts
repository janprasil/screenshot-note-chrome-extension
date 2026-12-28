import type { CapturePolicy, HostState, RecorderSettings, RecordingState } from './types.ts';

export const PROTOCOL_VERSION = 1;
// scripts/build.mjs sets the host of the Mac app environment (SN_EXTENSION_ENV); tests and the Store build use production.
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

/**
 * Settings that apply to recording: until the user confirms the first-run notice (Chrome Web Store prominent
 * disclosure, `disclosureSeen` in local storage) nothing is recorded, whatever the stored mode.
 */
export function effectiveSettings(stored: unknown, disclosureSeen: unknown): RecorderSettings {
  const settings = readSettings(stored);
  return disclosureSeen === true ? settings : { ...settings, mode: 'off' };
}

/** Values stored when the user confirms the notice. `disclosurePagesSeen` covers the pages of a video, which the first versions of the notice did not mention. */
export const DISCLOSURE_CONFIRMED = { disclosureSeen: true, disclosurePagesSeen: true };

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

/** Most extra names the host may add to one list, and the longest name (same as the Mac, docs/fixtures/contract.json). */
export const MAX_LIST = 200;
export const MAX_NAME_CHARS = 200;
/** A browser window matches the app's window bounds within this many points (each edge and size). */
export const WINDOW_TOLERANCE = 8;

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

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (text: string) => [...segmenter.segment(text)].length;

/** Swift's caseInsensitiveCompare: canonical equivalence and full case folding (straße = STRASSE, é = e\u0301). Dedup and redaction both compare names with it. */
export const foldName = (name: string) => name.trim().normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
const fold = foldName;
// Swift's CharacterSet.whitespaces (tab, space separators and U+200B) and the Mac's separators (",", ";", CharacterSet.newlines).
const SWIFT_SPACE = '\\t \\u00A0\\u1680\\u2000-\\u200B\\u202F\\u205F\\u3000';
const trimSwift = (name: string) => name.replace(new RegExp(`^[${SWIFT_SPACE}]+|[${SWIFT_SPACE}]+$`, 'gu'), '');
const SEPARATORS = /[,;\n\v\f\r\u0085\u2028\u2029]/u;

/**
 * The Mac's rule (ContextPolicy.names): split at "," ";" and line breaks, trimmed of Swift whitespace, without
 * control or format characters, at most MAX_NAME_CHARS grapheme clusters, duplicates compared with foldName
 * (as redaction does), and at most MAX_LIST accepted extra names, counted after filtering.
 */
export function mergeNames(defaults: string[], extra: unknown): string[] {
  const names = [...defaults];
  const seen = new Set(defaults.map(fold));
  if (!Array.isArray(extra)) return names;
  let added = 0;
  const parts = extra.flatMap((value) => (typeof value === 'string' ? value.split(SEPARATORS) : []));
  for (const value of parts) {
    if (added === MAX_LIST) break;
    const name = trimSwift(value);
    // Like Swift on the Mac: length in grapheme clusters, CharacterSet.controlCharacters is Cc and Cf.
    if (!name || graphemes(name) > MAX_NAME_CHARS || /[\p{Cc}\p{Cf}]/u.test(name) || seen.has(fold(name))) continue;
    seen.add(fold(name));
    names.push(name);
    added++;
  }
  return names;
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
