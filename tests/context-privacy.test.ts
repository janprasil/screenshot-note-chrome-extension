import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../src/lib/defaults.ts';
import { redactBody, redactHeaders, redactSecretsInText, redactUrl } from '../src/lib/redact.ts';
import type { PageInfo } from '../src/lib/types.ts';
import { loadBackground } from './fake-chrome.ts';

// Login artifacts, payment data, capability URLs, other sites and window choice stay out of the captured context.
const bodies = { ...DEFAULT_POLICY, includeBodies: true };
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
const page = (url: string, title: string): PageInfo => ({
  url, title, userAgent: 'u', language: 'cs',
  geometry: { screenX: 0, screenY: 0, outerWidth: 1, outerHeight: 1, innerWidth: 1, innerHeight: 1, devicePixelRatio: 1, scrollX: 0, scrollY: 0 },
});

// Login artifacts and payment data in bodies and console text.
test('form bodies hide ID tokens and SAML assertions', () => {
  const oneTap = redactBody(`credential=${jwt}&g_csrf_token=x&user=jan`, bodies).text!;
  assert.doesNotMatch(oneTap, /eyJzdWIiOiIxMjMifQ/);
  assert.match(oneTap, /user=jan/);
  assert.doesNotMatch(redactBody('SAMLResponse=PHNhbWxwOlJlc3BvbnNlPg%3D%3D&RelayState=x', bodies).text!, /PHNhbWxw/);
});

test('JSON bodies hide tokens, verifiers and payment data', () => {
  const secrets = { jwt, credential: jwt, assertion: 'ASSERTION-VALUE', code_verifier: 'VERIFIER-VALUE', cvc: '123', cc_number: '4111111111111111',
    pan: '5555555555554444', pin: '9876', iban: 'CZ6508000000192000145399', cookie: 'sid=SESSIONVALUE' };
  const text = redactBody(JSON.stringify({ ...secrets, user: 'jan' }), bodies).text!;
  for (const [key, value] of Object.entries(secrets)) assert.ok(!text.includes(value), `${key} kept: ${text}`);
  assert.match(text, /"user":"jan"/);
});

test('console text hides tokens and cookies logged as JSON', () => {
  const text = redactSecretsInText(JSON.stringify({ credential: jwt, jwt, cookie: 'sid=SESSIONVALUE', status: 'ok' }), DEFAULT_POLICY);
  assert.doesNotMatch(text, /eyJzdWIiOiIxMjMifQ|SESSIONVALUE/);
  assert.match(text, /"status":"ok"/);
});

test('JWTs and card numbers are hidden whatever the key', () => {
  const text = redactBody(JSON.stringify({ note: jwt, ref: '4111 1111 1111 1111', order: '1234567890' }), bodies).text!;
  assert.doesNotMatch(text, /eyJzdWIiOiIxMjMifQ|4111 1111 1111 1111/);
  // Číslo bez platného Luhnova součtu (číslo objednávky) zůstane.
  assert.match(text, /1234567890/);
  assert.doesNotMatch(redactSecretsInText(`token issued ${jwt}`, DEFAULT_POLICY), /eyJzdWIiOiIxMjMifQ/);
});

test('SAMLResponse in the query is hidden', () => {
  assert.doesNotMatch(redactUrl('https://sp.example/acs?SAMLResponse=PHNhbWxwOlJlc3BvbnNlPg', DEFAULT_POLICY), /PHNhbWxw/);
});

// Secrets in URL paths and in headers holding URLs.
test('capability URLs lose their secret path segment', () => {
  for (const url of ['https://hooks.slack.com/services/T000/B000/XXXXSECRETXXXXXXXXXXXXXX', 'https://discord.com/api/webhooks/123456789/abcDEFghiJKLmnoPQRstuVWXyz0123456789',
    'https://app.example/reset/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', 'https://screenshotnote.com/s/Q2hhbmdlTWVQbGVhc2VUaGlzSXNBVG9rZW4']) {
    const redacted = redactUrl(url, DEFAULT_POLICY);
    assert.ok(!redacted.includes(url.split('/').at(-1)!), `kept: ${redacted}`);
  }
});

test('ordinary REST paths stay readable', () => {
  for (const url of ['https://api.example/users/123/orders', 'https://api.example/items/0b7e5c1a-3f2d-4e8b-9a6c-1d2e3f4a5b6c', 'https://example.com/docs/getting-started'])
    assert.equal(redactUrl(url, DEFAULT_POLICY), url);
});

test('URLs inside the Link header are redacted', () => {
  const [link] = redactHeaders([{ name: 'Link', value: '<https://cdn.example/x.js?token=LINKSECRET>; rel=preload' }], DEFAULT_POLICY);
  assert.doesNotMatch(link.value, /LINKSECRET/);
  assert.match(link.value, /rel=preload/);
});

// Two windows of the same size; the Mac sends the front window's bounds and title.
const twinWindows = () => [
  { id: 1, focused: false, left: 0, top: 25, width: 1440, height: 875, tabs: [{ id: 1, windowId: 1, active: true, url: 'https://bank.example/', title: 'Bank' }] },
  { id: 2, focused: true, left: 0, top: 25, width: 1440, height: 875, tabs: [{ id: 2, windowId: 2, active: true, url: 'https://app.example/', title: 'App' }] },
];
async function twinCapture(target: Record<string, unknown>) {
  const windows = twinWindows();
  const bg = await loadBackground({ settings: { enabled: true, recordBodies: false, bufferMs: 300_000 }, windows,
    collect: (tabId) => ({ page: tabId === 1 ? page('https://bank.example/', 'Bank') : page('https://app.example/', 'App'), entries: [] }) });
  // Oprava může ptát Chrome na naposledy aktivní okno.
  (bg.chrome.windows as any).getLastFocused = async () => structuredClone(windows[1]);
  await tick();
  return bg.request({ type: 'capture.request', id: 'twin', target });
}

test('same-size windows: the window title decides', async () => {
  const reply = await twinCapture({ windowBounds: { x: 0, y: 25, width: 1440, height: 875 }, windowTitle: 'App' });
  assert.equal(reply.type, 'capture.result', JSON.stringify(reply));
  assert.equal(reply.bundle.page.url, 'https://app.example/');
});

test('same-size windows without a title never attach the other window', async () => {
  const reply = await twinCapture({ windowBounds: { x: 0, y: 25, width: 1440, height: 875 } });
  assert.ok(reply.type === 'capture.error' || reply.bundle.page.url === 'https://app.example/', `attached ${reply.bundle?.page?.url}`);
});

// Responses from another site that the page itself cannot read.
test('cross-site responses keep no headers or redirect path', async () => {
  const bg = await loadBackground({ settings: { enabled: true, recordBodies: false, bufferMs: 300_000 },
    windows: [{ id: 1, focused: true, left: 0, top: 0, width: 800, height: 600, tabs: [{ id: 1, windowId: 1, active: true, url: 'https://a.example/', title: 'A' }] }],
    collect: () => ({ page: page('https://a.example/', 'A'), entries: [] }) });
  await tick();
  const now = Date.now();
  const response = (requestId: string, url: string, type: string, statusCode: number, headers: { name: string; value: string }[]) => {
    bg.chrome.webRequest.onBeforeRequest.fire({ requestId, tabId: 1, url, method: 'GET', type, timeStamp: now, initiator: 'https://a.example' });
    bg.chrome.webRequest.onHeadersReceived.fire({ requestId, tabId: 1, url, statusCode, statusLine: `HTTP/1.1 ${statusCode}`, responseHeaders: headers, timeStamp: now + 5 });
    bg.chrome.webRequest.onCompleted.fire({ requestId, tabId: 1, url, statusCode, ip: '192.0.2.10', timeStamp: now + 10, fromCache: false });
  };
  response('own', 'https://a.example/api', 'xmlhttprequest', 200, [{ name: 'X-Request-Id', value: 'OWN-ID' }]);
  response('foreign', 'https://b.test/me', 'image', 302, [{ name: 'Location', value: 'https://b.test/users/jan' }, { name: 'X-User-Id', value: 'FOREIGN-USER' }]);
  const reply = await bg.request({ type: 'capture.request', id: 'xsite' });
  const entries = reply.bundle.har.log.entries;
  const own = JSON.stringify(entries.find((entry: any) => entry.request.url.startsWith('https://a.example/')));
  const foreign = JSON.stringify(entries.find((entry: any) => entry.request.url.startsWith('https://b.test/')));
  assert.match(own, /OWN-ID/, 'own responses keep their headers');
  assert.ok(foreign, 'cross-site request listed');
  assert.doesNotMatch(foreign, /users\/jan|FOREIGN-USER|192\.0\.2\.10/);
});
