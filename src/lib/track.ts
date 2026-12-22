// Element track during a video recording (ADR 0007, docs/PROTOCOL.md "Recording"). No DOM here: the content script
// measures rects (lib/track-page.ts), TrackDiffer turns them into delta frames, TrackStore in the worker collects them.
import type { PageGeometry } from './types.ts';

export const TRACK_FORMAT = 'screenshot-note-track';
/** Key in local storage while a track runs: a newly loaded document asks the worker whether it is the tracked tab. */
export const TRACK_FLAG = 'recordTrack';
export const DEFAULT_INTERVAL_MS = 150;
export const MIN_INTERVAL_MS = 50;
export const MAX_INTERVAL_MS = 1_000;
/** Most elements in one frame. */
export const MAX_FRAME_ELEMENTS = 300;
/** Most entries in the element dictionary of one track. */
export const MAX_TRACK_ELEMENTS = 5_000;
/** Most UTF-8 bytes of a track (ADR 0009); Chrome and the bridge take messages up to 64 MiB. */
export const MAX_TRACK_BYTES = 32 * 1024 * 1024;
const KEY = /^e[1-9][0-9]{0,5}$/;
const MAX_KEY = 999_999;
// Same limits as the sidecar (ADR 0007, point 3), so every track maps to a valid sidecar.
export const MAX_SELECTOR = 1_000;
export const MAX_TAG = 40;
export const MAX_LABEL = 200;
// Room for the track's own fields around frames and elements.
const BASE_BYTES = 1_024;

/** [x, y, width, height] in CSS pixels of the document, one decimal. */
export type TrackRect = [number, number, number, number];

export interface ElementDescription {
  selector: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
}

export type TrackElement = ElementDescription & { segment: number };

/** PageGeometry without scrollX/scrollY. */
export type TrackGeometry = Omit<PageGeometry, 'scrollX' | 'scrollY'>;
const GEOMETRY_KEYS = ['screenX', 'screenY', 'outerWidth', 'outerHeight', 'innerWidth', 'innerHeight', 'devicePixelRatio', 'visualViewport'];
const VIEWPORT_KEYS = ['offsetLeft', 'offsetTop', 'scale', 'width', 'height'];

export interface TrackFrame {
  t: number;
  segment: number;
  hidden?: true;
  scroll?: [number, number];
  geometry?: TrackGeometry;
  rects?: Record<string, TrackRect>;
  gone?: string[];
}

export interface Track {
  format: typeof TRACK_FORMAT;
  version: 1;
  intervalMs: number;
  elements: Record<string, TrackElement>;
  frames: TrackFrame[];
  trimmed: { frames: number; elements: number };
}

/** intervalMs from the host: default 150, clamped to 50–1000, whole milliseconds. */
export function parseIntervalMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_INTERVAL_MS;
  return Math.round(Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, value)));
}

export const roundTrack = (value: number) => Math.round(value * 10) / 10;

/**
 * The track clock in the worker and the page: whole ms since `since`. Not from performance.now(): it stands still while
 * the Mac sleeps, so a worker from before the sleep would be hours behind a new page.
 */
export const trackTime = (since = 0) => Math.max(0, Date.now() - since);

const sameRect = (a: TrackRect, b: TrackRect) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

/**
 * Delta frames for one segment (one document). Keys come from a WeakMap, so the same element keeps its key; the
 * description is computed once, at first sight. A frame is made only on a change and at most once per intervalMs.
 */
export class TrackDiffer<E extends object> {
  private readonly keys = new WeakMap<E, string>();
  private readonly state = new Map<string, TrackRect>();
  private scroll?: [number, number];
  private geometry?: string;
  private lastT = -Infinity;
  private nextKey: number;
  private segment: number;
  private readonly intervalMs: number;
  private readonly describe: (element: E) => ElementDescription | undefined;

  constructor(segment: number, firstKey: number, intervalMs: number, describe: (element: E) => ElementDescription | undefined) {
    this.segment = segment;
    this.nextKey = firstKey;
    this.intervalMs = intervalMs;
    this.describe = describe;
  }

  /** Milliseconds until a frame may be made. */
  nextDue(t: number): number {
    return Math.max(0, this.lastT + this.intervalMs - t);
  }

  /** A frame from measured rects (in selection order), or undefined when nothing changed or it is too early. */
  sample(t: number, scroll: [number, number], geometry: TrackGeometry, measured: Iterable<[E, TrackRect]>):
    { frame: TrackFrame; elements: Record<string, ElementDescription> } | undefined {
    if (t - this.lastT < this.intervalMs) return undefined;
    const full = this.scroll === undefined;
    const rects: Record<string, TrackRect> = {};
    const elements: Record<string, ElementDescription> = {};
    const seen = new Set<string>();
    let changed = full;
    for (const [element, rect] of measured) {
      if (seen.size >= MAX_FRAME_ELEMENTS) break;
      let key = this.keys.get(element);
      if (key === undefined) {
        if (this.nextKey > MAX_KEY) continue;
        const description = this.describe(element);
        // An element that cannot be described gets an empty key, so it is not described again.
        key = description ? `e${this.nextKey++}` : '';
        this.keys.set(element, key);
        if (description) elements[key] = description;
      }
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const before = this.state.get(key);
      if (!before || !sameRect(before, rect)) {
        rects[key] = rect;
        changed = true;
      }
    }
    const gone = [...this.state.keys()].filter((key) => !seen.has(key));
    const geometryText = JSON.stringify(geometry);
    const scrollChanged = full || this.scroll![0] !== scroll[0] || this.scroll![1] !== scroll[1];
    const geometryChanged = geometryText !== this.geometry;
    if (!changed && gone.length === 0 && !scrollChanged && !geometryChanged) return undefined;

    for (const key of gone) this.state.delete(key);
    for (const [key, rect] of Object.entries(rects)) this.state.set(key, rect);
    this.scroll = scroll;
    this.geometry = geometryText;
    this.lastT = t;
    const frame: TrackFrame = { t, segment: this.segment };
    if (scrollChanged) frame.scroll = scroll;
    if (geometryChanged) frame.geometry = geometry;
    if (Object.keys(rects).length > 0) frame.rects = rects;
    if (gone.length > 0) frame.gone = gone;
    return { frame, elements };
  }

  /** The tab was hidden: a hidden frame resets the state, the next frame is full. Undefined when already reset. */
  hide(t: number): TrackFrame | undefined {
    if (this.scroll === undefined) return undefined;
    this.reset();
    return { t, segment: this.segment, hidden: true };
  }

  /** The same document is tracked again (its tab is active again): keys stay, the next frame is full. */
  resume(segment: number, nextKey: number): void {
    this.segment = segment;
    // Keys handed out meanwhile by other documents must not be reused.
    this.nextKey = Math.max(this.nextKey, nextKey);
    this.reset();
  }

  private reset(): void {
    this.state.clear();
    this.scroll = undefined;
    this.geometry = undefined;
  }
}

/** The track of one recording, in the worker. Enforces the limits; frames of an old segment are refused. */
export class TrackStore {
  readonly track: Track;
  private segment = -1;
  private maxKey = 0;
  private bytes = BASE_BYTES;
  private lastT = 0;
  // After the first frame over the size limit nothing more is taken: later deltas would build on a missing frame.
  private full = false;
  private readonly dropped = new Set<string>();
  private segmentHidden = true;
  private readonly includeText: boolean;

  /** Without includeText the dictionary keeps neither text nor accessible name, like the screenshot map. */
  constructor(intervalMs: number, includeText = false) {
    this.includeText = includeText;
    this.track = { format: TRACK_FORMAT, version: 1, intervalMs, elements: {}, frames: [], trimmed: { frames: 0, elements: 0 } };
  }

  /**
   * A document joins the recording: a new segment, keys continue after the highest one seen. A document that comes
   * back (`resume`, its last segment) keeps that segment when no other one started since; segments never decrease.
   */
  startSegment(resume?: number): { segment: number; nextKey: number } {
    if (resume === undefined || resume !== this.segment) {
      this.segment++;
      this.segmentHidden = true;
    }
    return { segment: this.segment, nextKey: this.maxKey + 1 };
  }

  /** Adds a frame from the content script; false when it belongs to another segment (the sender should stop). */
  add(segment: unknown, frame: unknown, elements: unknown): boolean {
    if (segment !== this.segment) return false;
    if (!validFrame(frame) || frame.segment !== segment) return true;
    const described = elements && typeof elements === 'object' && !Array.isArray(elements) ? Object.entries(elements) : [];
    const accepted: Array<[string, TrackElement]> = [];
    const count = Object.keys(this.track.elements).length;
    for (const [key, description] of described) {
      if (!KEY.test(key) || key in this.track.elements || !validDescription(description)) continue;
      this.maxKey = Math.max(this.maxKey, Number(key.slice(1)));
      if (count + accepted.length >= MAX_TRACK_ELEMENTS) {
        this.dropped.add(key);
        this.track.trimmed.elements++;
        continue;
      }
      const { selector, tag, role, name, text } = description as ElementDescription;
      accepted.push([key, {
        selector, tag, ...(role !== undefined ? { role } : {}),
        ...(this.includeText && name !== undefined ? { name } : {}), ...(this.includeText && text !== undefined ? { text } : {}), segment,
      }]);
    }
    const known = (key: string) => !this.dropped.has(key) && (key in this.track.elements || accepted.some(([added]) => added === key));
    const clean: TrackFrame = { ...frame, t: Math.max(this.lastT, frame.t) };
    if (frame.rects) {
      clean.rects = Object.fromEntries(Object.entries(frame.rects).filter(([key]) => known(key)));
      if (Object.keys(clean.rects).length === 0) delete clean.rects;
    }
    if (frame.gone) {
      clean.gone = frame.gone.filter(known);
      if (clean.gone.length === 0) delete clean.gone;
    }
    if (!clean.hidden && !clean.rects && !clean.gone && !clean.scroll && !clean.geometry) return true;
    if (clean.hidden && this.segmentHidden) return true;
    this.push(clean, accepted);
    return true;
  }

  /** The worker hides the current segment (another tab became active). */
  hide(t: number): void {
    if (this.segment < 0 || this.segmentHidden) return;
    this.push({ t: Math.max(this.lastT, Math.round(t)), segment: this.segment, hidden: true }, []);
  }

  private push(frame: TrackFrame, elements: Array<[string, TrackElement]>): void {
    const size = utf8(JSON.stringify(frame)) + 1 + elements.reduce((sum, [key, element]) => sum + utf8(JSON.stringify({ [key]: element })), 0);
    if (this.full || this.bytes + size > MAX_TRACK_BYTES) {
      this.full = true;
      this.track.trimmed.frames++;
      return;
    }
    this.bytes += size;
    this.lastT = frame.t;
    this.segmentHidden = frame.hidden === true;
    for (const [key, element] of elements) this.track.elements[key] = element;
    this.track.frames.push(frame);
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const label = (value: unknown, max: number) => value === undefined || (typeof value === 'string' && value.length <= max);

function validDescription(value: unknown): value is ElementDescription {
  return isRecord(value) && typeof value.selector === 'string' && value.selector.length > 0 && value.selector.length <= MAX_SELECTOR
    && typeof value.tag === 'string' && value.tag.length > 0 && value.tag.length <= MAX_TAG
    && label(value.role, MAX_LABEL) && label(value.name, MAX_LABEL) && label(value.text, MAX_LABEL);
}

function validRect(value: unknown): value is TrackRect {
  return Array.isArray(value) && value.length === 4 && value.every(finite) && value[2] >= 0 && value[3] >= 0;
}

/** Only the PageGeometry fields, all numbers: the page must not pass anything else to the host. */
function validGeometry(value: unknown): value is TrackGeometry {
  return isRecord(value) && Object.entries(value).every(([key, field]) => GEOMETRY_KEYS.includes(key) && (key === 'visualViewport'
    ? isRecord(field) && Object.entries(field).every(([name, number]) => VIEWPORT_KEYS.includes(name) && finite(number))
    : finite(field)));
}

/** One frame in the shape of the contract; keys are checked against the dictionary by validateTrack. */
export function validFrame(value: unknown): value is TrackFrame {
  if (!isRecord(value) || !count(value.t) || !count(value.segment)) return false;
  if (value.hidden !== undefined) return value.hidden === true && Object.keys(value).length === 3;
  if (value.scroll !== undefined && !(Array.isArray(value.scroll) && value.scroll.length === 2 && value.scroll.every(finite))) return false;
  if (value.geometry !== undefined && !validGeometry(value.geometry)) return false;
  if (value.rects !== undefined && !(isRecord(value.rects) && Object.entries(value.rects).length <= MAX_FRAME_ELEMENTS
    && Object.entries(value.rects).every(([key, rect]) => KEY.test(key) && validRect(rect)))) return false;
  if (value.gone !== undefined && !(Array.isArray(value.gone) && value.gone.every((key) => typeof key === 'string' && KEY.test(key)))) return false;
  return Object.keys(value).every((key) => ['t', 'segment', 'scroll', 'geometry', 'rects', 'gone'].includes(key));
}

/** Whether a track has the contract's shape (ADR 0007, point 2): keys, limits, t and segment never decrease. */
export function validateTrack(value: unknown): value is Track {
  if (!isRecord(value) || value.format !== TRACK_FORMAT || value.version !== 1) return false;
  if (!Number.isInteger(value.intervalMs) || (value.intervalMs as number) < MIN_INTERVAL_MS || (value.intervalMs as number) > MAX_INTERVAL_MS) return false;
  if (!isRecord(value.trimmed) || !count(value.trimmed.frames) || !count(value.trimmed.elements)) return false;
  if (!isRecord(value.elements) || Object.keys(value.elements).length > MAX_TRACK_ELEMENTS) return false;
  for (const [key, element] of Object.entries(value.elements)) {
    if (!KEY.test(key) || !validDescription(element) || !count((element as TrackElement).segment)) return false;
  }
  if (!Array.isArray(value.frames)) return false;
  let t = 0;
  let segment = 0;
  for (const frame of value.frames) {
    if (!validFrame(frame) || frame.t < t || frame.segment < segment) return false;
    t = frame.t;
    segment = frame.segment;
    const keys = [...Object.keys(frame.rects ?? {}), ...(frame.gone ?? [])];
    if (!keys.every((key) => key in (value.elements as Record<string, unknown>))) return false;
  }
  return utf8(JSON.stringify(value)) <= MAX_TRACK_BYTES;
}
