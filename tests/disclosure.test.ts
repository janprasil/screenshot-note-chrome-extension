import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISCLOSURE_CONFIRMED, effectiveSettings } from '../src/lib/defaults.ts';
import { loadBackground, loadContent } from './fake-chrome.ts';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const app = { recordBodies: false, bufferMs: 300_000, mode: 'app', recordConsole: true, recordNetwork: true };
const request = (id: string) => ({ requestId: id, tabId: 1, url: `https://app.example.com/${id}`, method: 'GET', type: 'xmlhttprequest', timeStamp: Date.now() });
const status = (bg: Awaited<ReturnType<typeof loadBackground>>) =>
  new Promise<any>((resolve) => bg.chrome.runtime.onMessage.fire({ type: 'status' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));

test('without a confirmed notice the stored mode does not apply', () => {
  assert.equal(effectiveSettings(app, undefined).mode, 'off');
  assert.equal(effectiveSettings(app, 'yes').mode, 'off');
  assert.equal(effectiveSettings(app, true).mode, 'app');
  assert.equal(effectiveSettings({ ...app, mode: 'session' }, true).mode, 'session');
});

test('a fresh install records nothing until the notice is confirmed, then starts', async () => {
  const bg = await loadBackground({ settings: app, disclosureSeen: false });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 0, 'no page recorder before consent');
  assert.equal((await status(bg)).recording, false);
  bg.chrome.webRequest.onBeforeRequest.fire(request('before'));
  await tick(1_100);
  assert.equal(bg.session.data['net:1'], undefined, 'no network entry before consent');
  const refused = await bg.request({ type: 'capture.request', id: 'a' });
  assert.equal(refused.code, 'disabled');
  assert.match(refused.message, /Confirm the notice/);

  await bg.local.set({ disclosureSeen: true });
  await tick();
  assert.equal(bg.chrome.scripting.registered.length, 1, 'recorder registered after consent');
  assert.equal((await status(bg)).recording, true);
  bg.chrome.webRequest.onBeforeRequest.fire(request('after'));
  await tick(1_100);
  assert.equal((bg.session.data['net:1'] as unknown as any[]).length, 1);
});

test('install and update open the notice in a tab only when it was not confirmed', async () => {
  const fresh = await loadBackground({ settings: app, disclosureSeen: false });
  fresh.chrome.runtime.onInstalled.fire({ reason: 'install' });
  fresh.chrome.runtime.onInstalled.fire({ reason: 'chrome_update' });
  await tick();
  assert.deepEqual(fresh.chrome.tabs.created, [{ url: 'chrome-extension://ext/welcome.html' }]);
  // An update from a version without the gate stops recording, so it asks as well.
  fresh.chrome.runtime.onInstalled.fire({ reason: 'update' });
  await tick();
  assert.equal(fresh.chrome.tabs.created.length, 2);

  const seen = await loadBackground({ settings: app });
  seen.chrome.runtime.onInstalled.fire({ reason: 'install' });
  await tick();
  assert.deepEqual(seen.chrome.tabs.created, []);
});

test('pages of a video wait for the renewed notice; everything else keeps recording', async () => {
  const bg = await loadBackground({ settings: app, disclosurePagesSeen: false });
  bg.chrome.runtime.onInstalled.fire({ reason: 'update' });
  await tick();
  assert.deepEqual(bg.chrome.tabs.created, [{ url: 'chrome-extension://ext/welcome.html' }]);
  assert.equal((await status(bg)).recording, true);
  bg.port.onMessage.fire({ type: 'pages.start', id: 'one' });
  await tick();
  assert.equal('recordPages' in bg.local.data, false);
  await bg.local.set(DISCLOSURE_CONFIRMED);
  bg.port.onMessage.fire({ type: 'pages.start', id: 'two' });
  await tick();
  assert.equal(bg.local.data.recordPages, true);
});

test('the content script records nothing before consent', async () => {
  const page = await loadContent(app, { disclosureSeen: false });
  page.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['hidden'], url: 'https://app.example.com/' });
  const before = await page.collect();
  assert.equal(before.entries?.length ?? 0, 0);
  await page.chrome.storage.local.set({ disclosureSeen: true });
  await tick();
  page.emit({ kind: 'console', time: Date.now(), level: 'log', args: ['shown'], url: 'https://app.example.com/' });
  const after = await page.collect();
  assert.ok((after.entries ?? []).some((entry: any) => JSON.stringify(entry).includes('shown')));
  assert.ok(!(after.entries ?? []).some((entry: any) => JSON.stringify(entry).includes('hidden')));
});
