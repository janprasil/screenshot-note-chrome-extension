// Content script side of the element track (lib/track-page.ts, content.ts) over a fake DOM and mocked timers.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, FakeObserver, installFakeDom } from './fake-dom.ts';
import { FakeMessageChannel, installFakeChrome } from './fake-chrome.ts';
import { startPageTrack, type TrackSession } from '../src/lib/track-page.ts';
import type { ElementDescription, TrackFrame } from '../src/lib/track.ts';

const realPerformance = globalThis.performance;
beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  // The track clock follows the mocked Date.
  Object.defineProperty(globalThis, 'performance', { value: { timeOrigin: 0, now: () => Date.now() }, configurable: true, writable: true });
});
afterEach(() => {
  mock.timers.reset();
  Object.defineProperty(globalThis, 'performance', { value: realPerformance, configurable: true, writable: true });
});

// Mocked timers fire only timers due before a tick starts, so time moves in 1 ms steps.
const advance = (ms: number) => { for (let i = 0; i < ms; i++) mock.timers.tick(1); };

const session = (change: Partial<TrackSession> = {}): TrackSession => ({ segment: 0, nextKey: 1, startedAt: 0, intervalMs: 150, includeText: true, ...change });

function page() {
  const a = new FakeElement('button', 'save', { x: 10, y: 100, width: 80, height: 30 }, 'Save');
  const b = new FakeElement('li', 'row', { x: 0, y: 300, width: 900, height: 40 }, 'Row');
  const dom = installFakeDom([a, b]);
  const sent: Array<{ frame: TrackFrame; elements: Record<string, ElementDescription> }> = [];
  return { a, b, dom, sent, send: (frame: TrackFrame, elements: Record<string, ElementDescription>) => sent.push({ frame, elements }) };
}

const scrollTo = (dom: ReturnType<typeof installFakeDom>, y: number) => {
  dom.window.scrollY = y;
  dom.document.dispatchEvent(new Event('scroll'));
};

test('page track: the first frame is full, then at most one frame per intervalMs while the page scrolls', () => {
  const { a, b, dom, sent, send } = page();
  const track = startPageTrack(session(), send);
  dom.intersect(a, b);
  advance(100);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0].frame)), {
    t: 17, segment: 0, scroll: [0, 0], geometry: { screenX: 0, screenY: 0, outerWidth: 1000, outerHeight: 800, innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2 },
    rects: { e1: [10, 100, 80, 30], e2: [0, 300, 900, 40] },
  });
  assert.deepEqual(sent[0].elements, { e1: { selector: '#save', tag: 'button', text: 'Save' }, e2: { selector: '#row', tag: 'li', text: 'Row' } });

  // A scroll event every 10 ms for a second: frames follow the interval, not the events.
  for (let y = 1; y <= 100; y++) {
    scrollTo(dom, y * 5);
    advance(10);
  }
  const times = sent.map(({ frame }) => frame.t);
  assert(times.every((t, i) => i === 0 || t - times[i - 1] >= 150), times.join());
  assert(sent.length >= 6 && sent.length <= 8, `${sent.length} frames`);
  // Scrolling moves no element in document coordinates: only scroll changes.
  assert(sent.slice(1).every(({ frame }) => frame.scroll && !frame.rects), JSON.stringify(sent.at(-1)));
  assert(dom.animationFrames() < 20, `${dom.animationFrames()} animation frames`);

  // The last scroll position follows once the interval is over; then nothing changes and no frame is sent.
  advance(200);
  assert.deepEqual(sent.at(-1)!.frame.scroll, [0, 500]);
  const before = sent.length;
  advance(5_000);
  assert.equal(sent.length, before);
  track.stop();
});

test('page track: hidden sends a hidden frame and pauses; visible again sends a full frame with the same keys', () => {
  const { a, dom, sent, send } = page();
  const track = startPageTrack(session(), send);
  dom.intersect(a);
  advance(100);
  dom.setVisibility('hidden');
  assert.deepEqual(sent.at(-1)!.frame, { t: 100, segment: 0, hidden: true });
  scrollTo(dom, 50);
  advance(2_000);
  assert.equal(sent.length, 2, 'nothing while hidden');
  dom.setVisibility('visible');
  advance(100);
  assert.deepEqual(sent.at(-1)!.frame.rects, { e1: [10, 100, 80, 30] });
  assert.deepEqual(sent.at(-1)!.elements, {});
  track.stop();
});

test('page track: resume keeps the keys, takes the new segment and continues after the worker\'s next key', () => {
  const { a, b, dom, sent, send } = page();
  const track = startPageTrack(session(), send);
  dom.intersect(a);
  advance(100);
  track.resume(session({ segment: 2, nextKey: 7 }));
  dom.intersect(b);
  advance(200);
  const last = sent.at(-1)!;
  assert.equal(last.frame.segment, 2);
  assert.deepEqual(last.frame.rects, { e1: [10, 100, 80, 30], e7: [0, 300, 900, 40] }, 'a full frame: e1 again, b gets e7');
  assert.deepEqual(Object.keys(last.elements), ['e7']);
  track.stop();
});

test('page track: stop and pagehide end it; pagehide sends a hidden frame first', () => {
  const { a, dom, sent, send } = page();
  const track = startPageTrack(session(), send);
  dom.intersect(a);
  advance(100);
  track.stop();
  assert(FakeObserver.all.every((observer) => observer.disconnected));
  scrollTo(dom, 100);
  advance(2_000);
  assert.equal(sent.length, 1, 'nothing after stop');

  const second = page();
  startPageTrack(session(), second.send);
  second.dom.intersect(second.a);
  advance(100);
  second.dom.window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(second.sent.at(-1)!.frame, { t: Date.now(), segment: 0, hidden: true });
  assert(FakeObserver.all.every((observer) => observer.disconnected));
});

// ---------- content.ts: joining the track ----------

// Lets pending promise callbacks run; timers stay mocked.
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

async function loadTrackingContent() {
  const fake = installFakeChrome({ settings: { recordBodies: false, bufferMs: 300_000 } });
  fake.local.data.recordTrack = true;
  const { a, dom } = page();
  Object.assign(dom.window, { postMessage: () => {} });
  // In a browser globalThis is window (content.ts listens for pageshow on it).
  Object.assign(globalThis, { addEventListener: dom.window.addEventListener.bind(dom.window), location: { href: 'https://app.example.com/' }, MessageChannel: FakeMessageChannel });
  const joins: unknown[] = [];
  const frames: any[] = [];
  let segment = 0;
  (fake.chrome.runtime as any).sendMessage = async (message: any) => {
    if (message.type === 'record-frame') {
      frames.push(message);
      return { ok: true };
    }
    joins.push(message);
    // The worker answers after a while; the page keeps loading meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { segment: message.resume ? 0 : segment++, nextKey: 1, startedAt: 0, intervalMs: 150, includeText: true };
  };
  await import(`../src/content.ts?track=${Math.random()}`);
  return { fake, a, dom, joins, frames };
}

test('content: record-start while the page joins from the storage flag makes one join, not two segments', async () => {
  const { fake, a, dom, joins } = await loadTrackingContent();
  // The storage read resolves first, then the worker's record-start arrives before the join answer.
  await settle();
  fake.chrome.runtime.onMessage.fire({ type: 'record-start' }, {}, () => {});
  advance(60);
  await settle();
  assert.equal(joins.length, 1, JSON.stringify(joins));
  dom.intersect(a);
  fake.chrome.runtime.onMessage.fire({ type: 'record-stop' }, {}, () => {});
});

test('content: record-start on a running track resumes it (same keys) instead of starting a new one', async () => {
  const { fake, a, dom, joins, frames } = await loadTrackingContent();
  await settle();
  advance(60);
  await settle();
  dom.intersect(a);
  advance(100);
  const observers = FakeObserver.all.length;
  fake.chrome.runtime.onMessage.fire({ type: 'record-start' }, {}, () => {});
  await settle();
  advance(60);
  await settle();
  assert.deepEqual(joins, [{ type: 'record-join' }, { type: 'record-join', resume: true }]);
  assert.equal(FakeObserver.all.length, observers, 'the page track was not restarted');
  advance(200);
  assert.deepEqual(frames.at(-1).frame.rects, { e1: [10, 100, 80, 30] });
  fake.chrome.runtime.onMessage.fire({ type: 'record-stop' }, {}, () => {});
});

test('content: a page restored from the back/forward cache joins fresh as a new segment and sends frames again', async () => {
  const { a, dom, joins, frames } = await loadTrackingContent();
  await settle();
  advance(60);
  await settle();
  dom.intersect(a);
  advance(100);
  dom.window.dispatchEvent(new Event('pagehide'));
  assert.equal(frames.at(-1).frame.hidden, true);
  const before = frames.length;
  dom.window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  await settle();
  advance(60);
  await settle();
  // The new observers report what is in view, as a browser does on observe.
  dom.intersect(a);
  advance(200);
  assert.deepEqual(joins, [{ type: 'record-join' }, { type: 'record-join' }]);
  const restored = frames.slice(before);
  assert(restored.length >= 1, 'the restored page sends frames');
  assert.equal(restored[0].segment, 1);
  assert.deepEqual(restored[0].frame.rects, { e1: [10, 100, 80, 30] });
});
