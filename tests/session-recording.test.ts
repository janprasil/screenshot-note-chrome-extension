import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSettings, recordingState } from '../src/lib/defaults.ts';
import { RUNNING_APP, loadBackground, loadContent } from './fake-chrome.ts';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const FLUSH_MS = 1_100;
const session = { recordBodies: false, bufferMs: 300_000, mode: 'session', recordConsole: true, recordNetwork: true };
const app = { ...session, mode: 'app' };
const running = { appRunning: true, sessionActive: false };
const request = (id: string) => ({ requestId: id, tabId: 1, url: `https://app.example.com/${id}`, method: 'GET', type: 'xmlhttprequest', timeStamp: Date.now() });
const netKeys = (bg: Awaited<ReturnType<typeof loadBackground>>) => Object.keys(bg.session.data).filter((key) => key.startsWith('net:'));
const status = (bg: Awaited<ReturnType<typeof loadBackground>>) =>
  new Promise<any>((resolve) => bg.chrome.runtime.onMessage.fire({ type: 'status' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));

test('stored settings fall back to defaults field by field', () => {
  assert.deepEqual(readSettings({ mode: 'sometimes', recordConsole: 'no', bufferMs: -1 }), {
    recordBodies: false, recordConsole: true, recordNetwork: true, bufferMs: 300_000, mode: 'app',
  });
  // Settings from 0.1 have only an enabled switch.
  assert.equal(readSettings({ recordBodies: true, bufferMs: 60_000 }).mode, 'app');
  assert.equal(readSettings({ enabled: false }).mode, 'off');
  assert.deepEqual(recordingState(readSettings(session), running), { console: false, network: false, bodies: false });
  assert.deepEqual(recordingState(readSettings({ ...session, recordBodies: true, recordNetwork: false }), { appRunning: true, sessionActive: true }), { console: true, network: false, bodies: false });
});

test('nothing is recorded while the app is not running, in any mode', () => {
  const stopped = { appRunning: false, sessionActive: true };
  for (const mode of ['app', 'session', 'off']) assert.deepEqual(recordingState(readSettings({ mode }), stopped), { console: false, network: false, bodies: false }, mode);
  assert.deepEqual(recordingState(readSettings({ mode: 'app' }), running), { console: true, network: true, bodies: false });
  assert.deepEqual(recordingState(readSettings({ mode: 'off' }), { appRunning: true, sessionActive: true }), { console: false, network: false, bodies: false });
});

test('app mode records only between an online hello and the app going away', async () => {
  const bg = await loadBackground({ settings: app, hostHello: false, recorderStatus: () => ({ connected: false }) });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0, 'no recorder before the app says hello');
  assert.equal((await status(bg)).recording, false);
  bg.port.onMessage.fire({ type: 'hello', protocol: 1, app: { running: false } });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0, 'an offline hello does not start recording');

  // An app without session support (4.7) still enables app mode.
  bg.port.onMessage.fire({ type: 'hello', protocol: 1, app: { version: '4.7.0', running: true } });
  await tick();
  assert.deepEqual(bg.local.data.host, { appRunning: true, sessionActive: false });
  assert.equal(bg.chrome.scripting.registered.length, 1);
  bg.chrome.webRequest.onBeforeRequest.fire(request('during'));
  await tick(FLUSH_MS);
  assert.equal((bg.session.data['net:1'] as any[]).length, 1);

  bg.port.onMessage.fire({ type: 'hello', protocol: 1, app: { running: false } });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0);
  assert.deepEqual(netKeys(bg), [], 'buffers are dropped when the app stops');
  const refused = await bg.request({ type: 'capture.request', id: 'z' });
  assert.equal(refused.code, 'disabled');
});

test('a lost host connection stops app mode', async () => {
  const bg = await loadBackground({ settings: app });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 1);
  bg.port.onDisconnect.fire();
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0);
  assert.equal((await status(bg)).appRunning, false);
});

test('session mode records nothing until the host opens a session', async () => {
  const bg = await loadBackground({ settings: session, recorderStatus: () => ({ connected: false }) });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0, 'no page recorder without a session');
  bg.chrome.webRequest.onBeforeRequest.fire(request('before'));
  const refused = await bg.request({ type: 'capture.request', id: 'a' });
  assert.equal(refused.type, 'capture.error');
  assert.equal(refused.code, 'disabled');

  bg.port.onMessage.fire({ type: 'session.start', session: 'draft' });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, true);
  assert.equal(bg.chrome.scripting.registered.length, 1);
  assert.equal(bg.chrome.scripting.injected.length, 1, 'open tabs get the recorder at session start');
  bg.chrome.webRequest.onBeforeRequest.fire(request('during'));
  const reply = await bg.request({ type: 'capture.request', id: 'b' });
  assert.equal(reply.type, 'capture.result');
  assert.deepEqual(reply.bundle.har.log.entries.map((entry: any) => entry.request.url), ['https://app.example.com/during']);

  bg.port.onMessage.fire({ type: 'session.end', session: 'draft' });
  await tick(FLUSH_MS);
  assert.equal((bg.local.data.host as any).sessionActive, false);
  assert.equal(bg.chrome.scripting.registered.length, 0);
  assert.deepEqual(netKeys(bg), [], 'recorded requests are dropped when the session ends');
});

test('a session stays open until every reported session ends', async () => {
  const bg = await loadBackground({ settings: session });
  await tick();
  bg.port.onMessage.fire({ type: 'session.start', session: 'a' });
  bg.port.onMessage.fire({ type: 'session.start', session: 'b' });
  bg.port.onMessage.fire({ type: 'session.end', session: 'a' });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, true);
  bg.port.onMessage.fire({ type: 'session.end', session: 'b' });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, false);
});

test('an offline hello or a lost host ends every session', async () => {
  const bg = await loadBackground({ settings: session });
  await tick();
  bg.port.onMessage.fire(RUNNING_APP);
  bg.port.onMessage.fire({ type: 'session.start', session: 'draft' });
  await tick();
  assert.equal((await status(bg)).hostSessions, true);
  assert.equal((await status(bg)).sessionActive, true);

  // The bridge reports the app as gone.
  bg.port.onMessage.fire({ type: 'hello', protocol: 1, app: { running: false } });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, false);
  assert.equal((await status(bg)).hostSessions, false);
  assert.equal((await status(bg)).appRunning, false, 'a stopped app is not reported as too old');

  bg.port.onMessage.fire(RUNNING_APP);
  bg.port.onMessage.fire({ type: 'session.start', session: 'draft' });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, true);
  bg.port.onDisconnect.fire();
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, false);
});

test('session messages with a bad ID are ignored', async () => {
  const bg = await loadBackground({ settings: session });
  await tick();
  for (const bad of [undefined, 1, '', 'x'.repeat(201)]) bg.port.onMessage.fire({ type: 'session.start', session: bad });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, false);
});

test('at most MAX_SESSIONS IDs are kept open', async () => {
  const bg = await loadBackground({ settings: session });
  await tick();
  for (let index = 0; index < 33; index++) bg.port.onMessage.fire({ type: 'session.start', session: `s${index}` });
  // The 33rd ID was refused, so ending the first 32 closes everything.
  for (let index = 0; index < 32; index++) bg.port.onMessage.fire({ type: 'session.end', session: `s${index}` });
  await tick();
  assert.equal((bg.local.data.host as any).sessionActive, false);
});

test('a quick end and restart of a session leaves the page recorder registered', async () => {
  const bg = await loadBackground({ settings: session });
  await tick();
  bg.port.onMessage.fire({ type: 'session.start', session: 'draft' });
  bg.port.onMessage.fire({ type: 'session.end', session: 'draft' });
  bg.port.onMessage.fire({ type: 'session.start', session: 'draft' });
  await tick(50);
  assert.equal(bg.chrome.scripting.registered.length, 1);
});

test('app mode ignores sessions', async () => {
  const bg = await loadBackground({ settings: app });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 1);
  bg.port.onMessage.fire({ type: 'session.end', session: 'draft' });
  bg.chrome.webRequest.onBeforeRequest.fire(request('x'));
  const reply = await bg.request({ type: 'capture.request', id: 'c' });
  assert.equal(reply.bundle.har.log.entries.length, 1);
  // The pending flush writes into the global fake; let it finish before the next test replaces it.
  await tick(FLUSH_MS);
});

test('network switched off: no webRequest records and no HAR, even when the host asks', async () => {
  const bg = await loadBackground({ settings: { ...app, recordNetwork: false, recordBodies: true } });
  await tick();
  bg.chrome.webRequest.onBeforeRequest.fire(request('x'));
  await tick(FLUSH_MS);
  assert.equal(bg.session.data['net:1'], undefined);
  const reply = await bg.request({ type: 'capture.request', id: 'd', policy: { includeNetwork: true, includeBodies: true } });
  assert.equal(reply.bundle.policy.includeNetwork, false);
  assert.equal(reply.bundle.policy.includeBodies, false);
  assert.equal(reply.bundle.har, undefined);
});

test('console switched off: the content script keeps page requests but drops console entries', async () => {
  const content = await loadContent({ ...app, recordConsole: false });
  await tick();
  assert.deepEqual(content.config.at(-1), { type: 'config', enabled: true, console: false, network: true, recordBodies: false });
  content.emit({ kind: 'console', time: Date.now(), level: 'error', args: ['secret'], url: 'https://app.example.com/' });
  content.emit({ kind: 'request', time: Date.now(), api: 'fetch', method: 'GET', url: 'https://app.example.com/api' });
  const { entries } = await content.collect();
  assert.deepEqual(entries.map((entry: any) => entry.kind), ['request']);

  // Switching network off drops what was already buffered.
  await content.local.set({ settings: { ...app, recordConsole: true, recordNetwork: false } });
  const after = await content.collect();
  assert.deepEqual(after.entries, []);
});

test('content script follows the session state from local storage', async () => {
  const content = await loadContent(session);
  await tick();
  assert.equal(content.config.at(-1).enabled, false);
  content.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['before'], url: 'https://app.example.com/' });
  await tick();
  await content.local.set({ host: { appRunning: true, sessionActive: true } });
  await tick();
  assert.equal(content.config.at(-1).enabled, true);
  content.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['during'], url: 'https://app.example.com/' });
  const { entries } = await content.collect();
  assert.deepEqual(entries.map((entry: any) => entry.args[0]), ['during']);
});

test('a restarted worker leaves the host state alone until the app answers', async () => {
  const bg = await loadBackground({ settings: app, host: running, hostHello: false, session: { worker: true } });
  await tick();
  assert.deepEqual(bg.local.data.host, running, 'open tabs keep their buffers while the new worker waits');
  bg.port.onDisconnect.fire();
  await tick();
  assert.deepEqual(bg.local.data.host, { appRunning: false, sessionActive: false }, 'a disconnect is written even without a change in this worker');
});

test('status reflects settings saved just before it is asked', async () => {
  const bg = await loadBackground({ settings: { ...app, mode: 'off' } });
  assert.equal((await status(bg)).recording, false);
  // The popup asks right after saving, before onChanged reaches the worker.
  bg.local.data.settings = app;
  assert.equal((await status(bg)).recording, true);
});

test('a legacy off switch wins over a mode', () => {
  assert.equal(readSettings({ enabled: false, mode: 'session' }).mode, 'off');
});

test('after a browser restart the app is not known to run until it answers', async () => {
  // Session storage is empty after a browser restart; local storage still says the app ran.
  const bg = await loadBackground({ settings: app, host: running, hostHello: false });
  await tick();
  assert.deepEqual(bg.local.data.host, { appRunning: false, sessionActive: false });
  bg.port.onMessage.fire(RUNNING_APP);
  await tick();
  assert.deepEqual(bg.local.data.host, running);
});

test('dropping the buffers keeps the worker marker', async () => {
  const bg = await loadBackground({ settings: app });
  bg.chrome.webRequest.onBeforeRequest.fire(request('kept'));
  await tick(FLUSH_MS);
  bg.port.onMessage.fire({ type: 'hello', protocol: 1, app: { running: false } });
  await tick();
  assert.deepEqual(netKeys(bg), []);
  assert.equal(bg.session.data.worker, true, 'a later worker restart is not mistaken for a browser start');
});
