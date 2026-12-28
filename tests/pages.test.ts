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
  r.known(2, 'https://old.example/', 'Old');
  r.open(2, 'C', start + 5000, 'https://old.example/next', 'Next');
  assert.deepEqual(visible(r), [['https://a.example/', [[0, 1000]]], ['https://a.example/b', [[2000, 3000]]], ['https://old.example/', [[4000, 5000]]], ['https://old.example/next', [[5000, 10_000]]]]);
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

test('content script: messages from the page load that come before the settings are kept, unless recording is off', async () => {
  const early = [{ kind: 'console', time: Date.now(), level: 'error', args: ['on load'], url: '' }];
  const page = await loadContent(undefined, { early, settingsDelayMs: 15 });
  await tick(20);
  assert.deepEqual((await page.collect()).entries.map((item: any) => item.args[0]), ['on load']);
  const off = await loadContent({ ...settings, mode: 'off' }, { early, settingsDelayMs: 15 });
  await tick(20);
  assert.deepEqual((await off.collect()).entries, []);
});
