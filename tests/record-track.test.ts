// Element track during video recording (ADR 0007): keys, throttling, delta frames, segments, hidden tab, limits, size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHostMessage, recordError, recordResult } from '../src/lib/messages.ts';
import {
  MAX_FRAME_ELEMENTS, MAX_TRACK_BYTES, MAX_TRACK_ELEMENTS, TrackDiffer, TrackStore, trackTime, validFrame, validateTrack,
  type ElementDescription, type Track, type TrackRect,
} from '../src/lib/track.ts';
import { RUNNING_APP, loadBackground } from './fake-chrome.ts';

type El = { id: string };
const geometry = { screenX: 0, screenY: 0, outerWidth: 1000, outerHeight: 800, innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2 };
const describe = (element: El): ElementDescription => ({ selector: `#${element.id}`, tag: 'div' });
const differ = (segment = 0, firstKey = 1, interval = 150, describeFn = describe) => new TrackDiffer<El>(segment, firstKey, interval, describeFn);
const at = (element: El, rect: TrackRect): [El, TrackRect] => [element, rect];
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** State after each frame of a track, per segment, like the Mac reads it. */
function replay(track: Track): Array<{ t: number; segment: number; rects: Map<string, TrackRect> }> {
  const states: Array<{ t: number; segment: number; rects: Map<string, TrackRect> }> = [];
  let rects = new Map<string, TrackRect>();
  let segment = -1;
  for (const frame of track.frames) {
    if (frame.segment !== segment || frame.hidden) rects = new Map();
    segment = frame.segment;
    for (const key of frame.gone ?? []) rects.delete(key);
    for (const [key, rect] of Object.entries(frame.rects ?? {})) rects.set(key, rect);
    states.push({ t: frame.t, segment, rects: new Map(rects) });
  }
  return states;
}

test('the same element keeps its key; a description is computed once, at first sight', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  let described = 0;
  const d = differ(0, 1, 150, (element) => (described++, describe(element)));
  const first = d.sample(0, [0, 0], geometry, [at(a, [0, 0, 10, 10])])!;
  assert.deepEqual(first.elements, { e1: { selector: '#a', tag: 'div' } });
  const second = d.sample(150, [0, 0], geometry, [at(b, [0, 20, 10, 10]), at(a, [0, 5, 10, 10])])!;
  assert.deepEqual(Object.keys(second.elements), ['e2']);
  assert.deepEqual(second.frame.rects, { e2: [0, 20, 10, 10], e1: [0, 5, 10, 10] });
  // a leaves and comes back: same key, no new description.
  d.sample(300, [0, 0], geometry, [at(b, [0, 20, 10, 10])]);
  const back = d.sample(450, [0, 0], geometry, [at(a, [0, 5, 10, 10]), at(b, [0, 20, 10, 10])])!;
  assert.deepEqual(back.elements, {});
  assert.deepEqual(back.frame.rects, { e1: [0, 5, 10, 10] });
  assert.equal(described, 2);
});

test('throttling: at most one frame per intervalMs, and only on a change', () => {
  const a = { id: 'a' };
  const d = differ(0, 1, 150);
  const times: number[] = [];
  for (let t = 0; t <= 1000; t += 10) if (d.sample(t, [0, t], geometry, [at(a, [0, 0, 10, 10])])) times.push(t);
  assert.deepEqual(times, [0, 150, 300, 450, 600, 750, 900]);
  assert.equal(d.nextDue(950), 100);
  assert.equal(d.nextDue(1100), 0);
  // Nothing changes: no frame, however long it waits.
  assert.equal(d.sample(5000, [0, 900], geometry, [at(a, [0, 0, 10, 10])]), undefined);
});

test('frames are deltas: changed rects, gone keys, scroll and geometry only when they change', () => {
  const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const d = differ();
  const first = d.sample(0, [0, 0], geometry, [at(a, [0, 0, 10, 10]), at(b, [0, 100, 10, 10])])!.frame;
  assert.deepEqual(first, { t: 0, segment: 0, scroll: [0, 0], geometry, rects: { e1: [0, 0, 10, 10], e2: [0, 100, 10, 10] } });
  // Scrolling moves only the sticky element (document coordinates); b leaves, c enters.
  const next = d.sample(150, [0, 50], geometry, [at(a, [0, 50, 10, 10]), at(c, [0, 600, 10, 10])])!.frame;
  assert.deepEqual(next, { t: 150, segment: 0, scroll: [0, 50], rects: { e1: [0, 50, 10, 10], e3: [0, 600, 10, 10] }, gone: ['e2'] });
  const zoomed = { ...geometry, devicePixelRatio: 2.5 };
  assert.deepEqual(d.sample(300, [0, 50], zoomed, [at(a, [0, 50, 10, 10]), at(c, [0, 600, 10, 10])])!.frame, { t: 300, segment: 0, geometry: zoomed });
});

test('hidden tab: a hidden frame resets the state, the next frame is full', () => {
  const a = { id: 'a' };
  const d = differ();
  d.sample(0, [0, 0], geometry, [at(a, [0, 0, 10, 10])]);
  assert.deepEqual(d.hide(100), { t: 100, segment: 0, hidden: true });
  assert.equal(d.hide(120), undefined, 'already hidden');
  const back = d.sample(400, [0, 0], geometry, [at(a, [0, 0, 10, 10])])!;
  assert.deepEqual(back.frame, { t: 400, segment: 0, scroll: [0, 0], geometry, rects: { e1: [0, 0, 10, 10] } });
  assert.deepEqual(back.elements, {}, 'the key survives in the same document');
});

test('navigation starts a new segment: frames of the old one are refused, keys continue and do not carry over', () => {
  const store = new TrackStore(150);
  const first = store.startSegment();
  assert.deepEqual(first, { segment: 0, nextKey: 1 });
  const page = { id: 'a' };
  const old = differ(first.segment, first.nextKey);
  let sampled = old.sample(0, [0, 0], geometry, [at(page, [0, 0, 10, 10]), at({ id: 'b' }, [0, 20, 10, 10])])!;
  assert.equal(store.add(0, sampled.frame, sampled.elements), true);

  const second = store.startSegment();
  assert.deepEqual(second, { segment: 1, nextKey: 3 });
  // A late frame of the old document.
  sampled = old.sample(150, [0, 10], geometry, [at(page, [0, 10, 10, 10])])!;
  assert.equal(store.add(0, sampled.frame, sampled.elements), false);
  // The new document: even the "same" object gets a new key.
  const fresh = differ(second.segment, second.nextKey);
  sampled = fresh.sample(300, [0, 0], geometry, [at(page, [0, 0, 10, 10])])!;
  assert.equal(store.add(1, sampled.frame, sampled.elements), true);
  assert.deepEqual(store.track.frames.map((frame) => [frame.segment, Object.keys(frame.rects ?? {})]), [[0, ['e1', 'e2']], [1, ['e3']]]);
  assert.deepEqual(store.track.elements.e3, { selector: '#a', tag: 'div', segment: 1 });
  assert(validateTrack(store.track));
});

test('the worker hides the segment when another tab becomes active, once', () => {
  const store = new TrackStore(150);
  store.hide(10);
  assert.equal(store.track.frames.length, 0, 'nothing to hide before a segment');
  const { segment, nextKey } = store.startSegment();
  const d = differ(segment, nextKey);
  const sampled = d.sample(0, [0, 0], geometry, [at({ id: 'a' }, [0, 0, 10, 10])])!;
  store.add(segment, sampled.frame, sampled.elements);
  store.hide(200.4);
  store.hide(300);
  assert.deepEqual(store.track.frames.at(-1), { t: 200, segment: 0, hidden: true });
  assert.equal(store.track.frames.length, 2);
});

test('limits: 300 elements per frame, 5 000 in the dictionary, 32 MiB per track', (t) => {
  const many = Array.from({ length: 400 }, (_, i) => at({ id: `x${i}` }, [0, i, 10, 10]));
  const frame = differ().sample(0, [0, 0], geometry, many)!;
  assert.equal(Object.keys(frame.frame.rects!).length, MAX_FRAME_ELEMENTS);

  // Dictionary: new elements over the limit are dropped and counted; their rects leave the frames.
  const store = new TrackStore(150);
  const { segment, nextKey } = store.startSegment();
  const d = differ(segment, nextKey);
  for (let round = 0; round < 18; round++) {
    const sampled = d.sample(round * 150, [0, round], geometry, Array.from({ length: 300 }, (_, i) => at({ id: `r${round}-${i}` }, [0, i, 10, 10])))!;
    store.add(segment, sampled.frame, sampled.elements);
  }
  assert.equal(Object.keys(store.track.elements).length, MAX_TRACK_ELEMENTS);
  assert.equal(store.track.trimmed.elements, 18 * 300 - MAX_TRACK_ELEMENTS);
  assert(validateTrack(store.track), 'no frame refers to a dropped element');

  // Size: frames over 32 MiB are dropped and counted, and nothing is taken after the first drop.
  // Counting the size encodes each frame once, never the whole track again.
  let encoded = 0;
  const encode = TextEncoder.prototype.encode;
  t.mock.method(TextEncoder.prototype, 'encode', function (this: TextEncoder, text?: string) {
    encoded += text?.length ?? 0;
    return encode.call(this, text);
  });
  const big = new TrackStore(150);
  const s = big.startSegment();
  const items = Array.from({ length: 300 }, (_, i) => ({ id: `y${i}` }));
  const bd = differ(s.segment, s.nextKey);
  const rounds = 4_000;
  let offered = 0;
  for (let round = 0; round < rounds; round++) {
    const sampled = bd.sample(round * 150, [0, round], geometry, items.map((item, i): [El, TrackRect] => [item, [round + 0.1, i + 0.5, 123.4, 56.7]]))!;
    big.add(s.segment, sampled.frame, sampled.elements);
    offered += bytes(sampled.frame);
  }
  assert(encoded < offered * 1.01, `${encoded} characters encoded for ${offered} bytes of frames`);
  assert(big.track.trimmed.frames > 0);
  assert.equal(big.track.frames.length + big.track.trimmed.frames, rounds);
  assert(bytes(big.track) > MAX_TRACK_BYTES - 20_000, 'filled up to the limit');
  assert(bytes(big.track) <= MAX_TRACK_BYTES, `${bytes(big.track)} bytes`);
  assert(validateTrack(big.track));
});

test('record.* from the host: ids, intervalMs default and range', () => {
  assert.deepEqual(parseHostMessage({ type: 'record.start', id: 'r1' }), { type: 'record.start', id: 'r1', policy: undefined, target: undefined, intervalMs: 150 });
  const target = { windowTitle: 'App' };
  assert.deepEqual(parseHostMessage({ type: 'record.start', id: 'r1', target, policy: { includeElementText: false }, intervalMs: 10 }),
    { type: 'record.start', id: 'r1', target, policy: { includeElementText: false }, intervalMs: 50 });
  assert.equal((parseHostMessage({ type: 'record.start', id: 'r1', intervalMs: 5_000 }) as any).intervalMs, 1_000);
  assert.equal((parseHostMessage({ type: 'record.start', id: 'r1', intervalMs: '200' }) as any).intervalMs, 150);
  assert.deepEqual(parseHostMessage({ type: 'record.stop', id: 'r1' }), { type: 'record.stop', id: 'r1' });
  for (const bad of [{ type: 'record.start' }, { type: 'record.start', id: '' }, { type: 'record.stop', id: 'x'.repeat(201) }, { type: 'record.frame', id: 'r1' }]) {
    assert.equal(parseHostMessage(bad), undefined, JSON.stringify(bad));
  }
});

test('docs/fixtures/record-track.json (copy of ADR 0007 track.json) is a valid track; broken ones are not', () => {
  const fixture = JSON.parse(readFileSync(new URL('../docs/fixtures/record-track.json', import.meta.url), 'utf8'));
  assert(validateTrack(fixture));
  const broken = (change: (track: any) => void) => {
    const copy = structuredClone(fixture);
    change(copy);
    return validateTrack(copy);
  };
  assert.equal(broken((track) => (track.frames[2].t = 1)), false, 't decreases');
  assert.equal(broken((track) => (track.frames[6].segment = 0, track.frames[5].segment = 1)), false, 'segment decreases');
  assert.equal(broken((track) => (track.frames[0].rects.e99 = [0, 0, 1, 1])), false, 'unknown key');
  assert.equal(broken((track) => (track.elements.x1 = track.elements.e1)), false, 'bad key');
  assert.equal(broken((track) => (track.frames[4].scroll = [0, 0])), false, 'hidden frame with data');
  assert.equal(broken((track) => (track.frames[0].rects.e1 = [0, 0, -1, 1])), false, 'negative size');
  assert.equal(broken((track) => (track.elements.e1.name = 'x'.repeat(201))), false, 'name over 200');
  assert.equal(broken((track) => (track.format = 'other')), false);
});

/**
 * docs/test-pages/record-track.html as a model: sticky header with two buttons, the Save button moved by JS every 2 s,
 * a list of 200 rows 100 px apart; the page scrolls at 300 px/s. The tick runs every intervalMs like the content script.
 */
function scrollingPage(durationMs: number) {
  const viewport = { width: 1000, height: 700 };
  const header = { id: 'header' };
  const buttons = [{ id: 'scroll' }, { id: 'move' }];
  const mover = { id: 'mover' };
  const list = { id: 'list' };
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: `row${i + 1}` }));
  const pageHeight = 60 + 40 + 200 * 100 + 20;
  const rectsAt = (t: number, scrollY: number): Array<[El, TrackRect]> => {
    const all: Array<[El, TrackRect]> = [
      [header, [0, scrollY, 1000, 60]],
      [buttons[0], [120, scrollY + 16, 140, 28]],
      [buttons[1], [272, scrollY + 16, 160, 28]],
      [mover, [Math.floor(t / 2000) % 2 ? 700 : 500, 400, 100, 40]],
      [list, [0, 60, 1000, 200 * 100 + 40]],
      ...rows.map((row, i): [El, TrackRect] => [row, [20, 100 + i * 100, 960, 80]]),
    ];
    return all.filter(([, [, y, , h]]) => y + h > scrollY && y < scrollY + viewport.height);
  };
  const store = new TrackStore(150, true);
  const { segment, nextKey } = store.startSegment();
  const d = new TrackDiffer<El>(segment, nextKey, 150, (element) => ({ selector: `#${element.id}`, tag: 'li', text: `Row text of ${element.id}` }));
  const expected = new Map<number, Array<[El, TrackRect]>>();
  const keys = new Map<El, string>();
  for (let t = 0; t <= durationMs; t += 150) {
    const scrollY = Math.round(((t * 0.3) % (pageHeight - viewport.height)) * 10) / 10;
    const measured = rectsAt(t, scrollY);
    const sampled = d.sample(t, [0, scrollY], geometry, measured);
    if (!sampled) continue;
    for (const [key, description] of Object.entries(sampled.elements)) keys.set([...measured].find(([el]) => `#${el.id}` === description.selector)![0], key);
    store.add(segment, sampled.frame, sampled.elements);
    expected.set(t, measured);
  }
  return { track: store.track, expected, keys };
}

test('60 s of constant scrolling of the test page: under 1 MB and within 1 px of the real rects', () => {
  const { track, expected, keys } = scrollingPage(60_000);
  const size = bytes(track);
  console.log(`# track for 60 s of scrolling: ${size} bytes, ${track.frames.length} frames, ${Object.keys(track.elements).length} elements`);
  assert(size < 1_000_000, `${size} bytes`);
  assert(validateTrack(track));
  for (const state of replay(track)) {
    const measured = expected.get(state.t)!;
    assert.equal(state.rects.size, measured.length, `t ${state.t}`);
    for (const [element, rect] of measured) {
      const got = state.rects.get(keys.get(element)!)!;
      assert(got.every((value, i) => Math.abs(value - rect[i]) <= 1), `t ${state.t} ${element.id}`);
    }
  }
});

// ---------- worker: record.start / record.stop over the bridge ----------

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const app = { recordBodies: false, bufferMs: 300_000, mode: 'app', recordConsole: true, recordNetwork: true };
const content = (tabId: number, frameId = 0) => ({ id: 'ext', tab: { id: tabId }, frameId });
const fromContent = (bg: Awaited<ReturnType<typeof loadBackground>>, message: unknown, sender = content(1)) =>
  new Promise<any>((resolve) => {
    const answers = bg.chrome.runtime.onMessage.fire(message, sender, resolve);
    if (answers.every((answer) => answer === false)) setTimeout(() => resolve(undefined), 5);
  });

test('record.start → content joins and sends frames → record.stop returns the track', async () => {
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'record.start', id: 'rec-1', policy: { includeElementText: false }, intervalMs: 200 });
  await tick();
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 1, message: { type: 'record-start' } });
  assert.equal(bg.local.data.recordTrack, true, 'new documents ask to join');

  assert.equal(await fromContent(bg, { type: 'record-join' }, content(2)), undefined, 'another tab is not tracked');
  assert.equal(await fromContent(bg, { type: 'record-join' }, content(1, 3)), undefined, 'nor a subframe');
  const session = await fromContent(bg, { type: 'record-join' });
  assert.deepEqual({ ...session, startedAt: typeof session.startedAt }, { segment: 0, nextKey: 1, intervalMs: 200, includeText: false, startedAt: 'number' });
  const frame = { t: 0, segment: 0, scroll: [0, 0], geometry, rects: { e1: [0, 0, 10, 10] } };
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 0, frame, elements: { e1: { selector: 'h1', tag: 'h1' } } }), { ok: true });
  // A navigation: the new document joins as segment 1 and the old one is told to stop.
  assert.deepEqual((await fromContent(bg, { type: 'record-join' })).segment, 1);
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 0, frame: { ...frame, t: 100 }, elements: {} }), { ok: false });

  bg.port.onMessage.fire({ type: 'record.stop', id: 'rec-1' });
  await tick();
  const result = bg.sent.find((m: any) => m.type === 'record.result');
  assert.deepEqual(result, recordResult('rec-1', {
    format: 'screenshot-note-track', version: 1, intervalMs: 200,
    elements: { e1: { selector: 'h1', tag: 'h1', segment: 0 } }, frames: [frame as any], trimmed: { frames: 0, elements: 0 },
  }));
  assert.equal(bg.local.data.recordTrack, undefined);
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 1, message: { type: 'record-stop' } });
  bg.port.onMessage.fire({ type: 'record.stop', id: 'rec-1' });
  await tick();
  assert.deepEqual(bg.sent.at(-1), recordError('rec-1', 'disabled', 'No element recording with this id.'));
});

test('a track just under 32 MiB passes the worker whole, in one message below the 64 MiB of Chrome and the bridge', async () => {
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'record.start', id: 'long' });
  await tick();
  const { segment } = await fromContent(bg, { type: 'record-join' });
  const items = Array.from({ length: MAX_FRAME_ELEMENTS }, (_, i) => ({ id: `z${i}` }));
  const d = differ(segment);
  let size = 0;
  let frames = 0;
  while (size < MAX_TRACK_BYTES - 50_000) {
    const sampled = d.sample(frames * 150, [0, frames], geometry, items.map((item, i) => at(item, [frames + 0.1, i + 0.5, 123.4, 56.7])))!;
    size += bytes(sampled);
    frames++;
    assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment, ...sampled }), { ok: true });
  }
  bg.port.onMessage.fire({ type: 'record.stop', id: 'long' });
  await tick();
  const result = bg.sent.at(-1);
  assert.equal(result.type, 'record.result');
  assert.deepEqual(result.track.trimmed, { frames: 0, elements: 0 });
  assert.equal(result.track.frames.length, frames);
  assert(validateTrack(result.track));
  assert(bytes(result) > 31 * 1024 * 1024 && bytes(result) < 64 * 1024 * 1024, `${bytes(result)} bytes`);
});

test('without element texts the track has neither text nor accessible name (like the screenshot map)', async () => {
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'record.start', id: 'quiet', policy: { includeElementText: false } });
  await tick();
  const { segment } = await fromContent(bg, { type: 'record-join' });
  const frame = { t: 0, segment, scroll: [0, 0], rects: { e1: [0, 0, 10, 10] } };
  await fromContent(bg, { type: 'record-frame', segment, frame, elements: { e1: { selector: 'button', tag: 'button', role: 'tab', name: 'Secret name', text: 'Secret text' } } });
  bg.port.onMessage.fire({ type: 'record.stop', id: 'quiet' });
  await tick();
  assert.deepEqual(bg.sent.at(-1).track.elements, { e1: { selector: 'button', tag: 'button', role: 'tab', segment: 0 } });
});

test('record.error: elements off in the policy, recording off, no tab', async () => {
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'record.start', id: 'a', policy: { includeElements: false } });
  await tick();
  assert.deepEqual(bg.sent.at(-1), recordError('a', 'disabled', 'Elements are turned off in the capture policy.'));
  assert.equal(bg.local.data.recordTrack, undefined);

  const none = await loadBackground({ settings: app, windows: [] });
  none.port.onMessage.fire({ type: 'record.start', id: 'b' });
  await tick();
  assert.deepEqual(none.sent.at(-1), recordError('b', 'no-tab', 'No browser tab found.'));

  const off = await loadBackground({ settings: { ...app, mode: 'off' } });
  off.port.onMessage.fire({ type: 'record.start', id: 'c' });
  await tick();
  assert.equal(off.sent.at(-1).code, 'disabled');
});

test('a lost connection drops the track; a closed tab ends it but keeps what was recorded; a new start replaces', async () => {
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'record.start', id: 'one' });
  await tick();
  bg.port.onDisconnect.fire();
  await tick();
  assert.equal(await fromContent(bg, { type: 'record-join' }), undefined, 'dropped');
  assert.equal(bg.local.data.recordTrack, undefined);

  // The app restarted (new hello on the same connection): the track is dropped too.
  const again = await loadBackground({ settings: app });
  again.port.onMessage.fire({ type: 'record.start', id: 'one' });
  await tick();
  again.port.onMessage.fire(RUNNING_APP);
  await tick();
  assert.equal(await fromContent(again, { type: 'record-join' }), undefined);
  await replaceAndClose(again);
});

async function replaceAndClose(bg: Awaited<ReturnType<typeof loadBackground>>) {
  bg.port.onMessage.fire({ type: 'record.start', id: 'two' });
  await tick();
  bg.port.onMessage.fire({ type: 'record.start', id: 'three' });
  await tick();
  bg.port.onMessage.fire({ type: 'record.stop', id: 'two' });
  await tick();
  assert.equal(bg.sent.at(-1).type, 'record.error', 'replaced');

  const { segment } = await fromContent(bg, { type: 'record-join' });
  await fromContent(bg, { type: 'record-frame', segment, frame: { t: 5, segment, scroll: [0, 0] }, elements: {} });
  bg.chrome.tabs.onRemoved.fire(1);
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment, frame: { t: 9, segment, scroll: [0, 9] }, elements: {} }), { ok: false });
  bg.port.onMessage.fire({ type: 'record.stop', id: 'three' });
  await tick();
  assert.deepEqual(bg.sent.at(-1).track.frames, [{ t: 5, segment: 0, scroll: [0, 0] }]);
}

test('the track follows the active tab of its window: the old segment ends hidden, the new tab joins', async () => {
  const windows = [{ id: 1, focused: true, left: 0, top: 0, width: 1200, height: 800, tabs: [
    { id: 1, windowId: 1, active: true, url: 'https://a.example.com/', title: 'A' },
    { id: 2, windowId: 1, active: false, url: 'https://b.example.com/', title: 'B' },
  ] }];
  const bg = await loadBackground({ settings: app, windows });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  await fromContent(bg, { type: 'record-join' });
  await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 0, segment: 0, scroll: [0, 0] }, elements: {} });
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick();
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 2, message: { type: 'record-start' } });
  assert.equal((await fromContent(bg, { type: 'record-join' }, content(2))).segment, 1);
  bg.port.onMessage.fire({ type: 'record.stop', id: 'r' });
  await tick();
  assert.equal(bg.sent.at(-1).track.frames[1].hidden, true);
});

test('geometry from the page: only the PageGeometry fields as numbers; the track stays within 32 MiB of UTF-8', () => {
  const viewport = { offsetLeft: 0, offsetTop: 0, scale: 1, width: 1000, height: 700 };
  const frame = (geo: unknown) => ({ t: 0, segment: 0, scroll: [0, 0], geometry: geo });
  assert(validFrame(frame({ ...geometry, visualViewport: viewport })));
  assert(validFrame(frame({ innerWidth: 800 })), 'a changed subset');
  for (const bad of [
    { ...geometry, extra: 1 },
    { ...geometry, innerWidth: '800' },
    { ...geometry, scrollY: 10 },
    { ...geometry, visualViewport: { ...viewport, note: 1 } },
    { ...geometry, visualViewport: { ...viewport, scale: 'x' } },
    { ...geometry, visualViewport: { deep: { deeper: 'ž'.repeat(10) } } },
  ]) assert.equal(validFrame(frame(bad)), false, JSON.stringify(bad));

  // A compromised page sends big non-ASCII geometry: none of it may reach the track.
  const store = new TrackStore(150, true);
  const { segment } = store.startSegment();
  const payload = { ...geometry, visualViewport: { note: 'ž'.repeat(300_000) } };
  for (let i = 0; i < 20; i++) store.add(segment, { t: i * 150, segment, scroll: [0, i], geometry: payload }, {});
  assert(bytes(store.track) <= MAX_TRACK_BYTES, `${bytes(store.track)} bytes`);
});

const twoTabs = () => [{ id: 1, focused: true, left: 0, top: 0, width: 1200, height: 800, tabs: [
  { id: 1, windowId: 1, active: true, url: 'https://a.example.com/', title: 'A' },
  { id: 2, windowId: 1, active: false, url: 'https://b.example.com/', title: 'B' },
] }];

test('back on a tab tracked before: the same keys, a hidden frame in between and a full frame after', async () => {
  const bg = await loadBackground({ settings: app, windows: twoTabs() });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  await fromContent(bg, { type: 'record-join' });
  const full = { scroll: [0, 0], rects: { e1: [0, 0, 10, 10] } };
  await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 0, segment: 0, ...full }, elements: { e1: { selector: 'h1', tag: 'h1' } } });

  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick();
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 2, message: { type: 'record-start' } });
  assert(!bg.chrome.tabs.messages.some((m) => m.tabId === 1 && m.message.type === 'record-stop'), 'tab A keeps its keys');
  // A's own hidden frame comes late; A keeps running, nothing is taken.
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 30, segment: 0, hidden: true }, elements: {} }), { ok: true });
  const b = await fromContent(bg, { type: 'record-join' }, content(2));
  assert.deepEqual([b.segment, b.nextKey], [1, 2]);
  await fromContent(bg, { type: 'record-frame', segment: 1, frame: { t: 100, segment: 1, scroll: [0, 0], rects: { e2: [0, 0, 5, 5] } }, elements: { e2: { selector: 'p', tag: 'p' } } }, content(2));

  // Back on A: its document resumes. B's segment came in between, so the number grows, the keys stay.
  bg.chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await tick();
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 1, message: { type: 'record-start' } });
  const back = await fromContent(bg, { type: 'record-join', resume: true });
  assert.deepEqual([back.segment, back.nextKey], [2, 3]);
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 2, frame: { t: 200, segment: 2, ...full }, elements: {} }), { ok: true });
  bg.port.onMessage.fire({ type: 'record.stop', id: 'r' });
  await tick();
  const { track } = bg.sent.at(-1);
  assert(validateTrack(track));
  assert.deepEqual(track.frames.map((f: any) => [f.segment, f.hidden ?? Object.keys(f.rects ?? {})]),
    [[0, ['e1']], [0, true], [1, ['e2']], [1, true], [2, ['e1']]]);
  assert.deepEqual(Object.keys(track.elements), ['e1', 'e2']);
  assert.deepEqual(bg.chrome.tabs.messages.filter((m) => m.message.type === 'record-stop').map((m) => m.tabId).sort(), [1, 2], 'stop reaches every joined tab');
});

test('a late frame with new elements from a tab no longer tracked is refused; the tab rejoins with fresh keys', async () => {
  const bg = await loadBackground({ settings: app, windows: twoTabs() });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  await fromContent(bg, { type: 'record-join' });
  const full = { scroll: [0, 0], rects: { e1: [0, 0, 10, 10] } };
  await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 0, segment: 0, ...full }, elements: { e1: { selector: 'h1', tag: 'h1' } } });
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick();
  // A's frame with a new element e2 was in flight during the switch: not stored, so A must not keep e2 as described.
  const late = { t: 20, segment: 0, rects: { e1: [0, 0, 10, 10], e2: [0, 20, 10, 10] } };
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 0, frame: late, elements: { e2: { selector: 'h2', tag: 'h2' } } }), { ok: false });
  const b = await fromContent(bg, { type: 'record-join' }, content(2));
  assert.deepEqual([b.segment, b.nextKey], [1, 2]);
  await fromContent(bg, { type: 'record-frame', segment: 1, frame: { t: 100, segment: 1, scroll: [0, 0], rects: { e2: [0, 0, 5, 5] } }, elements: { e2: { selector: 'p', tag: 'p' } } }, content(2));
  // Back on A: its stopped page joins fresh, after B's keys.
  bg.chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await tick();
  const back = await fromContent(bg, { type: 'record-join' });
  assert.deepEqual([back.segment, back.nextKey], [2, 3]);
  bg.port.onMessage.fire({ type: 'record.stop', id: 'r' });
  await tick();
  assert.deepEqual(bg.sent.at(-1).track.elements.e2.selector, 'p');
});

test('back on the tab when no other document joined: the same segment, like the ADR fixture', async () => {
  const bg = await loadBackground({ settings: app, windows: twoTabs() });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  await fromContent(bg, { type: 'record-join' });
  const full = { scroll: [0, 0], rects: { e1: [0, 0, 10, 10] } };
  await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 0, segment: 0, ...full }, elements: { e1: { selector: 'h1', tag: 'h1' } } });
  // Tab B has no content script (chrome://, Web Store): it never joins.
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick();
  bg.chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await tick();
  // The page may send its first frame before the resume answer arrives.
  assert.deepEqual(await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 300, segment: 0, ...full }, elements: {} }), { ok: true });
  const back = await fromContent(bg, { type: 'record-join', resume: true });
  assert.equal(back.segment, 0);
  bg.port.onMessage.fire({ type: 'record.stop', id: 'r' });
  await tick();
  assert.deepEqual(bg.sent.at(-1).track.frames.map((f: any) => [f.segment, f.hidden ?? Object.keys(f.rects ?? {})]),
    [[0, ['e1']], [0, true], [0, ['e1']]]);
});

test('closing the tracked tab ends the track also when Chrome activates the next tab first', async () => {
  const windows = twoTabs();
  const bg = await loadBackground({ settings: app, windows });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  await fromContent(bg, { type: 'record-join' });
  await fromContent(bg, { type: 'record-frame', segment: 0, frame: { t: 5, segment: 0, scroll: [0, 0] }, elements: {} });
  windows[0].tabs.shift();
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  bg.chrome.tabs.onRemoved.fire(1);
  await tick();
  assert.equal(await fromContent(bg, { type: 'record-join' }, content(2)), undefined, 'the track did not move to the next tab');
  assert.equal(bg.local.data.recordTrack, undefined);
  bg.port.onMessage.fire({ type: 'record.stop', id: 'r' });
  await tick();
  assert.deepEqual(bg.sent.at(-1).track.frames, [{ t: 5, segment: 0, scroll: [0, 0] }]);
});

test('a tracked tab dragged to another window: the track follows tabs of its new window only', async () => {
  const windows = [...twoTabs(), { id: 2, focused: false, left: 0, top: 0, width: 800, height: 600, tabs: [
    { id: 3, windowId: 2, active: true, url: 'https://c.example.com/', title: 'C' },
  ] }];
  const bg = await loadBackground({ settings: app, windows });
  bg.port.onMessage.fire({ type: 'record.start', id: 'r' });
  await tick();
  const [dragged] = windows[0].tabs.splice(0, 1);
  windows[1].tabs.push({ ...dragged, windowId: 2 });
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick();
  assert.notDeepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 2, message: { type: 'record-start' } }, 'the old window is not followed');
  bg.chrome.tabs.onActivated.fire({ tabId: 3, windowId: 2 });
  await tick();
  assert.deepEqual(bg.chrome.tabs.messages.at(-1), { tabId: 3, message: { type: 'record-start' } });
});

// performance.now() stands still while the Mac sleeps, so a worker from before the sleep is behind a new page.
test('the track clock is the same in a worker from before a sleep and in a new page', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'performance')!;
  const { timeOrigin } = performance;
  const now = performance.now.bind(performance);
  let startedAt: number;
  Object.defineProperty(globalThis, 'performance', { value: { timeOrigin, now: () => now() - 5_688_000 }, configurable: true, writable: true });
  try {
    startedAt = trackTime();
  } finally {
    Object.defineProperty(globalThis, 'performance', real);
  }
  assert.ok(trackTime(startedAt) < 1_000, `${trackTime(startedAt)} ms after the start`);
});
