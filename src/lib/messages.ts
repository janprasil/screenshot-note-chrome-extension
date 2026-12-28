// Native Messaging contract with the Mac app (docs/PROTOCOL.md). One place for the message shapes in both
// directions; docs/fixtures/*.json are generated from these builders and read by the Mac tests.
import type { CaptureBundle } from './types.ts';
import { PROTOCOL_VERSION } from './defaults.ts';
import { parseIntervalMs, type Track } from './track.ts';

/** Why a capture failed; the Mac logs the code. */
export const CAPTURE_ERROR_CODES = ['disabled', 'no-tab', 'too-large', 'internal'] as const;
export type CaptureErrorCode = (typeof CAPTURE_ERROR_CODES)[number];

/** What the host said about itself in its hello. */
export interface HostInfo {
  protocol: number;
  /** False for the bridge's offline hello (the app quit or crashed). */
  appRunning: boolean;
  appVersion?: string;
  features: string[];
}

/** The video a capture.request is about: the id of its pages.start, the first frame (epoch ms) and the length. */
export interface RecordingRef {
  id: string;
  startedAt: number;
  durationMs: number;
}

export type HostToExtension =
  | { type: 'hello'; host: HostInfo }
  | { type: 'ping'; id: string }
  | { type: 'capture.request'; id: string; policy?: unknown; target?: unknown; recording?: RecordingRef }
  | { type: 'session.start' | 'session.end'; session: string }
  | { type: 'record.start'; id: string; policy?: unknown; target?: unknown; intervalMs: number }
  | { type: 'record.stop'; id: string }
  | { type: 'pages.start'; id: string; policy?: unknown; target?: unknown }
  | { type: 'pages.stop'; id: string };

export type ExtensionToHost =
  | { type: 'hello'; protocol: number; extensionVersion: string; browser: string; features: string[] }
  | { type: 'pong'; id: string; protocol: number; enabled: boolean; recording: boolean }
  | { type: 'capture.result'; id: string; bundle: CaptureBundle }
  | { type: 'capture.error'; id: string; code: CaptureErrorCode; message: string }
  | { type: 'record.result'; id: string; track: Track }
  | { type: 'record.error'; id: string; code: CaptureErrorCode; message: string };

/** What the extension announces in its hello, in this order. */
export const EXTENSION_FEATURES: readonly string[] = ['session', 'record', 'pages'];

/** Longest request or ping ID the extension echoes back. */
export const MAX_MESSAGE_ID_CHARS = 200;
const FEATURE = /^[a-z][a-z0-9.-]{0,39}$/;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const messageId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_MESSAGE_ID_CHARS ? value : undefined;

/** The host's hello, or undefined when it is not a hello the extension understands. */
export function parseHostHello(raw: Record<string, unknown>): HostInfo | undefined {
  if (!Number.isInteger(raw.protocol) || (raw.protocol as number) < 1) return undefined;
  const app = record(raw.app);
  const features = Array.isArray(raw.features) ? raw.features.filter((f): f is string => typeof f === 'string' && FEATURE.test(f)).slice(0, 16) : [];
  return {
    protocol: raw.protocol as number,
    // An app that does not say it is stopped is running (apps before the offline hello never sent `running`).
    appRunning: app?.running !== false,
    ...(typeof app?.version === 'string' && app.version.length <= 40 ? { appVersion: app.version } : {}),
    features,
  };
}

/** An invalid reference is ignored: the reply is then the same as without it. */
function parseRecording(input: unknown): RecordingRef | undefined {
  const raw = record(input);
  const id = messageId(raw?.id);
  const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
  return id && time(raw?.startedAt) && time(raw?.durationMs) ? { id, startedAt: raw.startedAt, durationMs: raw.durationMs } : undefined;
}

/** A message from the host in its typed shape; anything malformed is dropped. */
export function parseHostMessage(input: unknown): HostToExtension | undefined {
  const raw = record(input);
  if (!raw || typeof raw.type !== 'string') return undefined;
  switch (raw.type) {
    case 'hello': {
      const host = parseHostHello(raw);
      return host ? { type: 'hello', host } : undefined;
    }
    case 'ping': {
      const id = messageId(raw.id);
      return id ? { type: 'ping', id } : undefined;
    }
    case 'capture.request': {
      const id = messageId(raw.id);
      const recording = parseRecording(raw.recording);
      return id ? { type: 'capture.request', id, policy: raw.policy, target: raw.target, ...(recording ? { recording } : {}) } : undefined;
    }
    case 'session.start':
    case 'session.end':
      return typeof raw.session === 'string' ? { type: raw.type, session: raw.session } : undefined;
    case 'record.start': {
      const id = messageId(raw.id);
      return id ? { type: 'record.start', id, policy: raw.policy, target: raw.target, intervalMs: parseIntervalMs(raw.intervalMs) } : undefined;
    }
    case 'record.stop': {
      const id = messageId(raw.id);
      return id ? { type: 'record.stop', id } : undefined;
    }
    case 'pages.start': {
      const id = messageId(raw.id);
      return id ? { type: 'pages.start', id, policy: raw.policy, target: raw.target } : undefined;
    }
    case 'pages.stop': {
      const id = messageId(raw.id);
      return id ? { type: 'pages.stop', id } : undefined;
    }
    default:
      return undefined;
  }
}

/** Whether the extension can talk to this host; a different protocol is reported, not used. */
export function hostCompatible(host: HostInfo): boolean {
  return host.protocol === PROTOCOL_VERSION;
}

/** Which side to update when the protocols differ. */
export function protocolUpdate(host: HostInfo): 'app' | 'extension' {
  return host.protocol > PROTOCOL_VERSION ? 'extension' : 'app';
}

/** Diagnostic text (popup tooltip) when the protocols differ. */
export function protocolMismatch(host: HostInfo): string {
  return protocolUpdate(host) === 'extension'
    ? `The Screenshot Note app uses a newer bridge protocol (${host.protocol}). Update the extension.`
    : `The Screenshot Note app uses an older bridge protocol (${host.protocol}). Update the app.`;
}

export const extensionHello = (extensionVersion: string, browser: string): ExtensionToHost =>
  ({ type: 'hello', protocol: PROTOCOL_VERSION, extensionVersion, browser, features: [...EXTENSION_FEATURES] });
export const pong = (id: string, enabled: boolean, recording: boolean): ExtensionToHost =>
  ({ type: 'pong', id, protocol: PROTOCOL_VERSION, enabled, recording });
export const captureResult = (id: string, bundle: CaptureBundle): ExtensionToHost => ({ type: 'capture.result', id, bundle });
export const captureError = (id: string, code: CaptureErrorCode, message: string): ExtensionToHost => ({ type: 'capture.error', id, code, message });
export const recordResult = (id: string, track: Track): ExtensionToHost => ({ type: 'record.result', id, track });
export const recordError = (id: string, code: CaptureErrorCode, message: string): ExtensionToHost => ({ type: 'record.error', id, code, message });
