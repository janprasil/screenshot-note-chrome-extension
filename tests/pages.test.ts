// Pages of a video (ADR 0013): which page an entry belongs to, limits, and the worker and content script wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bundleBytes, buildFittingBundle } from '../src/lib/capture.ts';
import { normalizePolicy } from '../src/lib/defaults.ts';
import { parseHostMessage } from '../src/lib/messages.ts';
import { MAX_PAGES, PageRecording, addressKey, readablePage } from '../src/lib/pages.ts';
import type { PageEntry } from '../src/lib/types.ts';
import { RUNNING_APP, loadBackground, loadContent } from './fake-chrome.ts';

const geometry = { screenX: 0, screenY: 0, outerWidth: 1200, outerHeight: 800, innerWidth: 0, innerHeight: 0, devicePixelRatio: 0, scrollX: 0, scrollY: 0 };
const all = { console: true, network: true, bodies: true };
const start = 1_000_000;
const recorder = (maxChars?: number) => new PageRecording('rec', 1, geometry, all, maxChars);
const log = (t: number, text = 'x'): PageEntry => ({ kind: 'console', time: start + t, level: 'log', args: [text], url: 'https://a.example/' });
const get = (id: string, tabId: number, t: number, type = 'xmlhttprequest', extra = {}) =>
  ({ requestId: id, tabId, url: `https://a.example/${id}`, method: 'GET', type, startTime: start + t, time: start + t, statusCode: 200, ...extra });
const visible = (r: PageRecording, ms = 10_000) => r.finish(start, ms).pages.map(({ url, visible }) => [url, visible]);
const owners = (r: PageRecording, ms = 10_000) => Object.fromEntries(r.finish(start, ms).network.map((entry) => [entry.requestId, entry.pageref]));

test('a page is a path or a hash route, not a parameter or an anchor', () => {
  const key = addressKey('https://a.example/list');
  for (const url of ['https://a.example/list?q=1', 'https://a.example/list#part']) assert.equal(addressKey(url), key, url);
  for (const url of ['https://a.example/list/1', 'https://a.example/list#/cart', 'https://a.example/list#!cart', 'https://b.example/list']) assert.notEqual(addressKey(url), key, url);
  assert.equal(addressKey('https://a.example/#/cart?x=1'), addressKey('https://a.example/#/cart?x=2'));
  assert.deepEqual(['https://a.example/', 'file:///a.html', 'chrome://version', 'https://chromewebstore.google.com/detail/x', 'about:blank', '', undefined].map(readablePage), [true, true, false, false, false, false, false]);
});

test('SPA back to an address adds a span; a reload is a new page', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 90_000, 'https://a.example/', 'Home');
  r.address('A', start + 1000, 'https://a.example/cart', 'Home');
  r.address('A', start + 1300, 'https://a.example/cart', 'Cart');
  r.address('A', start + 2000, 'https://a.example/', 'Home');
  r.open(1, 'B', start + 3000, 'https://a.example/', 'Home');
  assert.deepEqual(visible(r), [['https://a.example/', [[0, 1000], [2000, 3000]]], ['https://a.example/cart', [[1000, 2000]]], ['https://a.example/', [[3000, 10_000]]]]);
  assert.equal(r.finish(start, 10_000).pages[1].title, 'Cart');
});

test('a page the extension cannot read, a closed tab and a tab without a content script', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  r.blank(1, start + 1000);
  r.open(1, 'B', start + 2000, 'https://a.example/b', 'B');
  r.show(start + 3000);
  r.show(start + 4000, 2);
  r.known(2, start + 4000, 'https://old.example/', 'Old');
  r.open(2, 'C', start + 5000, 'https://old.example/next', 'Next');
  assert.deepEqual(visible(r), [['https://a.example/', [[0, 1000]]], ['https://a.example/b', [[2000, 3000]]], ['https://old.example/', [[4000, 5000]]], ['https://old.example/next', [[5000, 10_000]]]]);
});

test('coming back to a tab does not rewrite what it showed before', () => {
  // The recording starts on a page the extension cannot read, so nothing is known about the tab yet.
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start + 2000, 'https://a.example/', 'A');
  r.show(start + 3000, 2);
  r.show(start + 4000, 1);
  r.known(1, start + 4000, 'https://a.example/', 'A');
  assert.deepEqual(visible(r), [['https://a.example/', [[2000, 3000], [4000, 10_000]]]]);
  // A tab without a content script moved on while it was hidden.
  const old = recorder();
  old.show(start - 5, 1);
  old.known(1, start - 5, 'https://old.example/', 'Old');
  old.show(start + 1000, 2);
  old.show(start + 2000, 1);
  old.known(1, start + 2000, 'https://old.example/b', 'B');
  assert.deepEqual(visible(old), [['https://old.example/', [[0, 1000]]], ['https://old.example/b', [[2000, 10_000]]]]);
  // A page that could not be loaded keeps its address in the tab.
  old.blank(1, start + 3000);
  old.show(start + 4000, 2);
  old.show(start + 5000, 1);
  old.known(1, start + 5000, 'https://old.example/refused', '');
  assert.deepEqual(visible(old)[1], ['https://old.example/b', [[2000, 3000]]]);
});

test('a request the page made before an address change is one request of the old page', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  r.log(1, 'A', { kind: 'request', time: start + 1000, method: 'GET', url: 'https://a.example/x', status: 500 } as PageEntry, true);
  r.address('A', start + 1002, 'https://a.example/next', 'A');
  r.request(get('x', 1, 1003, 'xmlhttprequest', { statusCode: 500 }), 'A');
  const { pages, dropped, entries, network } = r.finish(start, 10_000);
  const bundle = buildFittingBundle({ page: { ...pages[1], userAgent: '', language: '', geometry }, entries, network, video: { recording: { startedAt: start, durationMs: 10_000 }, pages, dropped }, policy: normalizePolicy({}, all), extensionVersion: '0' })! as any;
  assert.deepEqual([bundle.har.log.entries.map((entry: any) => entry.pageref), bundle.pages.map((page: any) => page.summary.requestCount)], [['page_1'], [1, 0]]);
});

test('a long recording is paired and bundled before the app gives up', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  for (let i = 0; i < 6000; i++) {
    r.log(1, 'A', { kind: 'request', time: start + i * 90, method: 'GET', url: `https://a.example/r${i}`, status: 200 } as PageEntry, true);
    r.request(get(`r${i}`, 1, i * 90 + 1), 'A');
  }
  const began = performance.now();
  const { pages, dropped, entries, network } = r.finish(start, 600_000);
  const bundle = buildFittingBundle({ page: { ...pages[0], userAgent: '', language: '', geometry }, entries, network, video: { recording: { startedAt: start, durationMs: 600_000 }, pages, dropped }, policy: normalizePolicy({}, all), extensionVersion: '0' })!;
  const took = performance.now() - began;
  assert.equal(bundle.pages![0].summary.requestCount, 6000);
  assert(took < 3000, `${Math.round(took)} ms`);
});

test('the size limit and switched off sources and bodies also free the requests', () => {
  const body = 'b'.repeat(10_000);
  const r = recorder(100_000);
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'T'.repeat(5000));
  for (let i = 0; i < 100; i++) r.request(get(`r${i}`, 1, i, 'xmlhttprequest', { requestBody: body }), 'A');
  assert.deepEqual([r.find('r0'), r.find('r99')?.requestBody, r.finish(start, 10_000).pages[0].title.length], [undefined, body, 1000]);
  const kept = r.finish(start, 10_000).network.length;
  r.restrict({ console: true, network: true, bodies: false });
  assert.deepEqual([r.find('r99')?.requestBody, r.finish(start, 10_000).network.length], [undefined, kept]);
  // The freed space is used again.
  for (let i = 100; i < 200; i++) r.request(get(`r${i}`, 1, i), 'A');
  assert.equal(r.finish(start, 10_000).network.length, kept + 100);
  r.restrict({ console: true, network: false, bodies: false });
  assert.deepEqual([r.find('r199'), r.finish(start, 10_000).network], [undefined, []]);
});

test('requests: the document request belongs to the page it loads, others to the page visible when they start', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  r.request(get('before', 1, -1), 'A');
  r.request(get('a', 1, 500), 'A');
  // A slow navigation: redirect and document, meanwhile the old page still loads something.
  r.request(get('nav', 1, 1000, 'main_frame', { statusCode: 302 }));
  r.request(get('nav', 1, 1100, 'main_frame'));
  r.request(get('old', 1, 2000), 'A');
  r.request(get('early', 1, 2950), 'B');
  r.open(1, 'B', start + 3000, 'https://a.example/b', 'B');
  r.request(get('download', 1, 4000, 'main_frame', { error: 'net::ERR_ABORTED' }));
  // A background tab is not recorded; its document request counts once the tab is shown.
  r.request(get('hidden', 2, 4500), 'C');
  r.request(get('nav2', 2, 5000, 'main_frame'));
  r.show(start + 5100, 2);
  r.open(2, 'C', start + 5200, 'https://a.example/c', 'C');
  r.request(get('after', 2, 10_000), 'C');
  assert.deepEqual(owners(r), { a: 'page_1', nav: 'page_2', old: 'page_1', early: 'page_2', download: 'page_2', nav2: 'page_3' });
  assert.equal(r.finish(start, 10_000).network.length, 7);
});

test('console: only the visible page inside the video', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  r.open(2, 'B', start - 10, 'https://b.example/', 'B');
  r.log(1, 'A', log(-1, 'before'), true);
  r.log(1, 'A', log(0, 'first'), true);
  r.log(2, 'B', log(10, 'background'), false);
  r.show(start + 1000, 2);
  // Sent just before the switch, delivered after it.
  r.log(1, 'A', log(999, 'late'), false);
  r.log(1, 'A', log(1000, 'hidden'), false);
  r.open(2, 'C', start + 2000, 'https://b.example/c', 'C');
  r.log(2, 'C', log(1995, 'before its content script'), true);
  r.log(2, 'C', log(10_000, 'after'), true);
  assert.deepEqual(r.finish(start, 10_000).entries.map((entry: any) => [entry.args[0], entry.pageref]), [['first', 'page_1'], ['late', 'page_1'], ['before its content script', 'page_3']]);
});

test('console entries are in time order also when a late one arrives after the switch', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  r.open(2, 'B', start - 10, 'https://b.example/', 'B');
  r.show(start + 1000, 2);
  r.log(2, 'B', log(1001, 'first of B'), true);
  r.log(1, 'A', log(999, 'last of A'), false);
  assert.deepEqual(r.finish(start, 10_000).entries.map((entry: any) => entry.args[0]), ['last of A', 'first of B']);
});

test('limits: whole recording without an age limit, oldest entries first out, 500 pages', () => {
  const r = recorder(3000);
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  for (let i = 0; i < 9; i++) r.log(1, 'A', log(i * 60_000, String(i).repeat(400)), true);
  const kept = r.finish(start, 600_000).entries.map((entry: any) => entry.args[0][0]);
  assert.deepEqual([kept.at(-1), kept.length > 3 && kept.length < 8, kept.join('') === '012345678'.slice(-kept.length)], ['8', true, true]);

  const many = recorder();
  many.show(start - 5, 1);
  many.open(1, 'A', start - 10, 'https://a.example/0', '0');
  for (let i = 1; i < 502; i++) many.address('A', start + i * 10, `https://a.example/${i}?token=abcdef`, 'ř'.repeat(1000));
  many.log(1, 'A', log(4995), true);
  many.log(1, 'A', log(5015), true);
  const { pages, dropped, entries, network } = many.finish(start, 10_000);
  assert.deepEqual([pages.length, pages.at(-1)!.id, dropped, entries.map((entry) => entry.pageref)], [MAX_PAGES, 'page_500', 2, ['page_500']]);
  const bundle = buildFittingBundle({ page: { ...pages[0], userAgent: '', language: '', geometry }, entries, network, video: { recording: { startedAt: start, durationMs: 10_000 }, pages, dropped }, policy: normalizePolicy({}, all), extensionVersion: '0' })!;
  assert.deepEqual([bundle.trimmed, bundle.pages!.length], [{ bodies: false, network: 0, console: 0, elements: 0, pages: 2 }, 500]);
});

test('a reduced bundle keeps all pages and their full summaries', () => {
  const r = recorder();
  r.show(start - 5, 1);
  r.open(1, 'A', start - 10, 'https://a.example/', 'A');
  for (let i = 0; i < 200; i++) r.log(1, 'A', { ...log(i, 'x'.repeat(500)), level: 'error' } as PageEntry, true);
  r.address('A', start + 1000, 'https://a.example/b', 'B');
  for (let i = 0; i < 20; i++) r.log(1, 'A', log(2000 + i, 'y'.repeat(500)), true);
  const { pages, dropped, entries, network } = r.finish(start, 10_000);
  const input = { page: { ...pages[1], userAgent: '', language: '', geometry }, entries, network, video: { recording: { startedAt: start, durationMs: 10_000 }, pages, dropped }, policy: normalizePolicy({}, all), extensionVersion: '0' };
  const bundle = buildFittingBundle(input, 30_000)!;
  assert(bundleBytes(bundle) <= 30_000);
  assert(bundle.trimmed!.console > 100 && bundle.console.at(-1)!.pageref === 'page_2');
  assert.deepEqual([bundle.pages!.map((page) => page.summary.consoleErrors), bundle.summary.consoleErrors], [[200, 0], 200]);
});

test('messages: pages.* and the recording reference are validated', () => {
  assert.deepEqual(parseHostMessage({ type: 'pages.start', id: 'a' }), { type: 'pages.start', id: 'a', policy: undefined, target: undefined });
  assert.equal(parseHostMessage({ type: 'pages.start' }), undefined);
  assert.equal(parseHostMessage({ type: 'pages.stop', id: 1 }), undefined);
  const recording = { id: 'a', startedAt: 5, durationMs: 6 };
  assert.deepEqual((parseHostMessage({ type: 'capture.request', id: 'q', recording }) as any).recording, recording);
  for (const bad of [null, 'a', { ...recording, id: '' }, { ...recording, startedAt: '5' }, { ...recording, durationMs: 0 }, { ...recording, durationMs: 1.5 }]) {
    assert.equal('recording' in parseHostMessage({ type: 'capture.request', id: 'q', recording: bad })!, false, JSON.stringify(bad));
  }
});

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const settings = { recordBodies: false, bufferMs: 300_000, mode: 'app', recordConsole: true, recordNetwork: true };
const tab = (id: number, url: string, active = false) => ({ id, windowId: 1, active, url, title: `T${id}` });

async function recording() {
  const windows = [{ id: 1, focused: true, left: 10, top: 20, width: 1200, height: 800, tabs: [tab(1, 'https://a.example/', true), tab(2, 'https://b.example/')] }];
  const bg = await loadBackground({ settings, windows, collect: () => undefined });
  const page = (tabId: number, documentId: string, message: Record<string, unknown>) =>
    bg.chrome.runtime.onMessage.fire(message, { id: 'ext', frameId: 0, documentId, tab: { id: tabId, windowId: 1 } }, () => {});
  bg.port.onMessage.fire({ type: 'pages.start', id: 'rec-1', target: { windowBounds: { x: 10, y: 20, width: 1200, height: 800 } } });
  await tick();
  const ask = (id: string, startedAt: number, extra = {}) => bg.request({ type: 'capture.request', id, recording: { id: 'rec-1', startedAt, durationMs: Date.now() - startedAt + 1, ...extra } });
  return { ...bg, page, ask, windows };
}

test('worker: the console of a page that is gone, tabs and requests over the buffer limits reach the bundle', async () => {
  const bg = await recording();
  assert.equal(bg.local.data.recordPages, true);
  bg.page(1, 'A', { type: 'page-state', time: Date.now() - 5000, url: 'https://a.example/', title: 'A', loaded: true });
  const startedAt = Date.now();
  await tick(5);
  bg.page(1, 'A', { type: 'page-entry', entry: { kind: 'console', time: Date.now(), level: 'error', args: ['kept'], url: 'https://a.example/' } });
  bg.page(1, 'A', { type: 'page-entry', entry: { kind: 'nonsense' } });
  const request = (requestId: string, extra = {}) => ({ requestId, tabId: 1, url: `https://a.example/${requestId}`, method: 'GET', type: 'xmlhttprequest', timeStamp: Date.now(), ...extra });
  // Over 500 requests the tab buffer drops the first; its later completion is still recorded for the video.
  for (let i = 0; i < 510; i++) bg.chrome.webRequest.onBeforeRequest.fire(request(`r${i}`));
  bg.chrome.webRequest.onCompleted.fire(request('r0', { statusCode: 500, statusLine: 'HTTP/1.1 500 Oops' }));
  await tick(5);
  bg.page(1, 'B', { type: 'page-state', time: Date.now(), url: 'https://a.example/next', title: 'Next', loaded: true });
  await tick(5);
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  bg.chrome.tabs.onActivated.fire({ tabId: 9, windowId: 7 });
  await tick(5);
  const { bundle } = await bg.ask('q1', startedAt);
  assert.deepEqual(bundle.pages.map((page: any) => [page.id, page.url]), [['page_1', 'https://a.example/'], ['page_2', 'https://a.example/next'], ['page_3', 'https://b.example/']]);
  assert.deepEqual(bundle.console.map((entry: any) => [entry.args[0], entry.pageref]), [['kept', 'page_1']]);
  assert.deepEqual([bundle.har.log.entries.length, bundle.summary.failedRequests.length, bundle.pages[0].summary.failedCount], [510, 1, 1]);
  assert.deepEqual([bundle.page.url, bundle.page.geometry], ['https://b.example/', { ...geometry, screenX: 10, screenY: 20 }]);
  // The recording ends with the answer.
  assert.equal('recordPages' in bg.local.data, false);
  assert.equal('pages' in (await bg.ask('q2', startedAt)).bundle, false);
});

test('worker: stop, another id, a new hello and recording switched off give the answer of today', async () => {
  for (const end of [
    (bg: any) => bg.port.onMessage.fire({ type: 'pages.stop', id: 'rec-1' }),
    (bg: any) => bg.port.onMessage.fire({ type: 'pages.start', id: 'rec-2' }),
    (bg: any) => bg.port.onMessage.fire(RUNNING_APP),
    async (bg: any) => { await bg.local.set({ settings: { ...settings, mode: 'off' } }); await bg.local.set({ settings }); },
  ]) {
    const bg = await recording();
    const startedAt = Date.now();
    bg.page(1, 'A', { type: 'page-state', time: startedAt - 5, url: 'https://a.example/', title: 'A', loaded: true });
    await end(bg);
    await tick();
    const { bundle } = await bg.ask('q', startedAt);
    assert.equal('pages' in bundle || 'recording' in bundle, false);
  }
  const bg = await recording();
  bg.port.onMessage.fire({ type: 'pages.stop', id: 'other' });
  await tick(5);
  assert('pages' in (await bg.ask('q', Date.now() - 5)).bundle, 'a stop of another recording changes nothing');
});

test('worker: an unreadable page is a gap and a source switched off is deleted', async () => {
  const bg = await recording();
  const startedAt = Date.now();
  bg.page(1, 'A', { type: 'page-state', time: startedAt - 5, url: 'https://a.example/', title: 'A', loaded: true });
  bg.page(1, 'A', { type: 'page-entry', entry: { kind: 'console', time: Date.now(), level: 'error', args: ['secret'], url: '' } });
  await bg.local.set({ settings: { ...settings, recordConsole: false } });
  await bg.local.set({ settings });
  await tick();
  bg.chrome.tabs.onUpdated.fire(1, { status: 'loading' }, { id: 1 });
  await tick();
  const { bundle } = await bg.ask('q', startedAt);
  assert.deepEqual([bundle.console, bundle.pages.length], [[], 1]);
  assert(bundle.pages[0].visible[0][1] < bundle.recording.durationMs);
});

test('worker: `page` is the page open at the end, also when the user came back to it', async () => {
  const bg = await recording();
  bg.page(1, 'A', { type: 'page-state', time: Date.now() - 5, url: 'https://a.example/', title: 'A', loaded: true });
  const startedAt = Date.now();
  await tick(5);
  bg.chrome.tabs.onActivated.fire({ tabId: 2, windowId: 1 });
  await tick(5);
  bg.chrome.tabs.onActivated.fire({ tabId: 1, windowId: 1 });
  await tick(5);
  const { bundle } = await bg.ask('q', startedAt);
  assert.deepEqual([bundle.pages.map((page: any) => page.url), bundle.page.url], [['https://a.example/', 'https://b.example/'], 'https://a.example/']);
});

test('worker: an error page is a gap also without the network source', async () => {
  const bg = await recording();
  await bg.local.set({ settings: { ...settings, recordNetwork: false } });
  await tick();
  const startedAt = Date.now();
  bg.page(1, 'A', { type: 'page-state', time: startedAt - 5, url: 'https://a.example/', title: 'A', loaded: true });
  await tick(5);
  bg.chrome.webRequest.onErrorOccurred.fire({ requestId: 'x', tabId: 1, url: 'https://gone.example/', method: 'GET', type: 'main_frame', timeStamp: Date.now(), error: 'net::ERR_NAME_NOT_RESOLVED' });
  await tick(20);
  const { bundle } = await bg.ask('q', startedAt);
  assert(bundle.pages[0].visible[0][1] < bundle.recording.durationMs - 10);
});

test('content script: reports its address and entries only while a video is recorded', async () => {
  const page = await loadContent();
  const sent: any[] = [];
  (page.chrome.runtime as any).sendMessage = async (message: any) => { sent.push(message); };
  const entry = (text: string) => page.emit({ kind: 'console', time: Date.now(), level: 'log', args: [text], url: '' });
  entry('before');
  await tick(20);
  assert.equal(sent.length, 0);
  await page.local.set({ recordPages: true });
  entry('during');
  await tick(20);
  assert.deepEqual(sent.map((message) => message.type), ['page-state', 'page-entry']);
  assert.deepEqual([sent[0].url, sent[0].title, sent[0].loaded, sent[1].entry.args], ['https://app.example.com/', 'Page', true, ['during']]);
  page.document.title = 'Changed';
  await tick(600);
  assert.deepEqual([sent[2].type, sent[2].title, 'loaded' in sent[2]], ['page-state', 'Changed', false]);
  await page.local.set({ recordPages: undefined });
  entry('after');
  await tick(20);
  assert.equal(sent.length, 3);
  assert.deepEqual((await page.collect()).entries.map((item: any) => item.args[0]), ['before', 'during', 'after']);
});

test('content script: a page left right after an address change keeps its own title', async () => {
  const navigation = new EventTarget();
  Object.assign(globalThis, { navigation });
  const page = await loadContent();
  Reflect.deleteProperty(globalThis, 'navigation');
  const sent: any[] = [];
  (page.chrome.runtime as any).sendMessage = async (message: any) => { sent.push(message); };
  await page.local.set({ recordPages: true });
  await tick(20);
  const go = (path: string) => { location.href = `https://app.example.com${path}`; navigation.dispatchEvent(new Event('currententrychange')); };
  go('/cart');
  page.document.title = 'Cart';
  go('/pay');
  page.document.title = 'Pay';
  await tick(600);
  const r = recorder();
  r.show(start - 5, 1);
  sent.forEach(({ url, title, loaded }, i) => (loaded ? r.open(1, 'A', start - 10, url, title) : r.address('A', start + i * 100, url, title)));
  assert.deepEqual(r.finish(start, 10_000).pages.map(({ url, title }) => [new URL(url).pathname, title]), [['/', 'Page'], ['/cart', 'Cart'], ['/pay', 'Pay']]);
  await page.local.set({ recordPages: undefined });
});

test('content script: a page restored from the back/forward cache loses nothing it logs right away', async () => {
  const shown: ((event: object) => void)[] = [];
  Object.assign(globalThis, { addEventListener: (type: string, listener: (event: object) => void) => { if (type === 'pageshow') shown.push(listener); } });
  const page = await loadContent();
  Reflect.deleteProperty(globalThis, 'addEventListener');
  const sent: any[] = [];
  (page.chrome.runtime as any).sendMessage = async (message: any) => { sent.push(message); };
  await page.local.set({ recordPages: true });
  await tick(20);
  sent.length = 0;
  const get = page.local.get.bind(page.local);
  page.local.get = async (keys: any) => { await tick(50); return get(keys); };
  for (const listener of shown) listener({ persisted: true });
  page.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['on pageshow'], url: '' });
  await tick(20);
  assert.deepEqual(sent.map((message) => message.type), ['page-state', 'page-entry']);
  // The recording ended while the page was in the cache.
  page.local.data.recordPages = undefined;
  await tick(100);
  page.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['after'], url: '' });
  await tick(20);
  assert.equal(sent.length, 2);
});

test('content script: messages from the page load that come before the settings are kept, unless recording is off', async () => {
  const early = [{ kind: 'console', time: Date.now(), level: 'error', args: ['on load'], url: '' }];
  const page = await loadContent(undefined, { early, settingsDelayMs: 15 });
  await tick(20);
  assert.deepEqual((await page.collect()).entries.map((item: any) => item.args[0]), ['on load']);
  const off = await loadContent({ ...settings, mode: 'off' }, { early, settingsDelayMs: 15 });
  await tick(20);
  assert.deepEqual((await off.collect()).entries, []);
});
