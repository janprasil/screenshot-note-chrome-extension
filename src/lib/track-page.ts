// Content script side of the element track: observers pick the candidates in the viewport, a throttled tick measures
// only those and TrackDiffer makes delta frames. The page is never walked per frame and errors never reach it.
import { describeElement, hiddenStyle, isCandidate, measurable, pageGeometry, uniqueInDocument } from './elements.ts';
import { MAX_FRAME_ELEMENTS, MAX_LABEL, MAX_SELECTOR, MAX_TAG, TrackDiffer, roundTrack, trackTime, type ElementDescription, type TrackFrame, type TrackRect } from './track.ts';

/** What the worker answers to record-join. */
export interface TrackSession {
  segment: number;
  nextKey: number;
  /** performance.timeOrigin + performance.now() in the worker when record.start arrived. */
  startedAt: number;
  intervalMs: number;
  includeText: boolean;
}

export function isTrackSession(value: unknown): value is TrackSession {
  const raw = value as Record<string, unknown> | undefined;
  return !!raw && Number.isInteger(raw.segment) && Number.isInteger(raw.nextKey) && Number.isFinite(raw.startedAt)
    && Number.isInteger(raw.intervalMs) && typeof raw.includeText === 'boolean';
}

// Caps on observed candidates and on nodes visited per discovery, so a huge DOM costs a bounded amount.
const MAX_CANDIDATES = 20_000;
const MAX_VISITED = 50_000;
// In-view candidates measured per tick at most, until MAX_FRAME_ELEMENTS pass the filters.
const MAX_MEASURED = 2_000;
// Without events the page is still checked this often (moves the observers do not report, e.g. transforms).
const IDLE_MS = 1_000;

export interface PageTrack {
  /** The worker answered a resume: same keys, possibly a new segment. */
  resume: (session: TrackSession) => void;
  stop: () => void;
}

/** Starts the track of this document. */
export function startPageTrack(session: TrackSession, send: (frame: TrackFrame, elements: Record<string, ElementDescription>) => void): PageTrack {
  const differ = new TrackDiffer<Element>(session.segment, session.nextKey, session.intervalMs, (element) => describe(element, session.includeText));
  const order = new WeakMap<Element, number>();
  let candidates = 0;
  const inView = new Set<Element>();
  const now = () => trackTime(session.startedAt);

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerAt = Infinity;
  let raf: number | undefined;

  function schedule(delay = differ.nextDue(now())): void {
    if (stopped || document.visibilityState === 'hidden' || raf !== undefined) return;
    const at = Date.now() + delay;
    if (at >= timerAt) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timer = undefined;
      timerAt = Infinity;
      raf = requestAnimationFrame(tick);
    }, delay);
  }

  function tick(): void {
    raf = undefined;
    if (stopped) return;
    let changed = false;
    try {
      const { scrollX: _x, scrollY: _y, ...geometry } = pageGeometry();
      const result = differ.sample(now(), [roundTrack(window.scrollX), roundTrack(window.scrollY)], geometry, measure());
      if (result) {
        send(result.frame, result.elements);
        changed = true;
      }
    } catch {
      // The DOM belongs to the page; a failed tick is skipped.
    }
    // While something moves (animation, smooth scroll), keep sampling at the interval; a tick that came too early
    // (a visible or resumed page) tries again when the interval is over.
    schedule(changed ? session.intervalMs : differ.nextDue(now()) || IDLE_MS);
  }

  function measure(): Array<[Element, TrackRect]> {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const result: Array<[Element, TrackRect]> = [];
    let measured = 0;
    // Discovery order stands in for document order, like the screenshot map.
    for (const element of [...inView].sort((a, b) => order.get(a)! - order.get(b)!)) {
      if (result.length >= MAX_FRAME_ELEMENTS || measured++ >= MAX_MEASURED) break;
      if (!element.isConnected) {
        inView.delete(element);
        continue;
      }
      const rect = element.getBoundingClientRect();
      if (!measurable(rect, width, height) || hiddenStyle(getComputedStyle(element))) continue;
      result.push([element, [roundTrack(rect.x + scrollX), roundTrack(rect.y + scrollY), roundTrack(rect.width), roundTrack(rect.height)]]);
    }
    return result;
  }

  const intersection = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) inView.add(entry.target);
      else inView.delete(entry.target);
    }
    schedule();
  });
  const resize = new ResizeObserver(() => schedule());

  function discover(root: Node): void {
    if (candidates >= MAX_CANDIDATES) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let visited = 0;
    for (let node = walker.currentNode as Element | null; node && visited++ < MAX_VISITED; node = walker.nextNode() as Element | null) {
      if (node.nodeType !== Node.ELEMENT_NODE || order.has(node) || !isCandidate(node)) continue;
      order.set(node, candidates++);
      intersection.observe(node);
      resize.observe(node);
      if (candidates >= MAX_CANDIDATES) return;
    }
  }

  // New nodes become candidates; style and class changes (elements moved by scripts) trigger a tick.
  const mutations = new MutationObserver((records) => {
    try {
      for (const record of records) for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) discover(node);
    } catch {
      // Ignore; the next mutation tries again.
    }
    schedule();
  });

  const onScroll = () => schedule();
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') return schedule(0);
    const frame = differ.hide(now());
    if (frame) send(frame, {});
  };
  const onPageHide = () => {
    const frame = differ.hide(now());
    if (frame) send(frame, {});
    stop();
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    if (raf !== undefined) cancelAnimationFrame(raf);
    intersection.disconnect();
    resize.disconnect();
    mutations.disconnect();
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
  }

  mutations.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  if (document.documentElement) discover(document.documentElement);
  // Capture catches scrolling of inner containers too.
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  schedule(0);
  return {
    resume(next) {
      differ.resume(next.segment, next.nextKey);
      schedule(0);
    },
    stop,
  };
}

/** Description like the screenshot map, within the sidecar limits; undefined leaves the element out. */
function describe(element: Element, includeText: boolean): ElementDescription | undefined {
  const { selector, tag, role, name, text } = describeElement(element, includeText, uniqueInDocument);
  if (selector.length > MAX_SELECTOR || tag.length > MAX_TAG) return undefined;
  const description: ElementDescription = { selector, tag };
  if (role) description.role = role.slice(0, MAX_LABEL);
  // Without texts the accessible name stays out too, like the screenshot map (capture.ts).
  if (name && includeText) description.name = name;
  if (text) description.text = text;
  return description;
}
