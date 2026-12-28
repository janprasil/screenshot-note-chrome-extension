// Bridge contract with the Mac app. Generates docs/fixtures/*.json (UPDATE_FIXTURES=1) and otherwise checks
// that they match the code; the Mac tests read the same files (copied to the Mac repo, see docs/fixtures/README.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { buildFittingBundle } from '../src/lib/capture.ts';
import { DEFAULT_POLICY, MAX_LIST, MAX_NAME_CHARS, PROTOCOL_VERSION, WINDOW_TOLERANCE, mergeNames, normalizePolicy } from '../src/lib/defaults.ts';
import { redactBody, redactHeaders, redactUrl } from '../src/lib/redact.ts';
import { CAPTURE_ERROR_CODES, captureError, captureResult, extensionHello, hostCompatible, parseHostMessage, pong, protocolMismatch, recordError, recordResult } from '../src/lib/messages.ts';
import { timelineBundle } from './pages-timeline.ts';
import { RUNNING_APP, loadBackground } from './fake-chrome.ts';

const dir = new URL('../docs/fixtures/', import.meta.url);
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// Edge input from a host: duplicates in other case, control characters, too long names, more than the limit.
const hostPolicy = {
  redactHeaders: [
    ' X-Tenant ', 'x-tenant', 'X-TENANT', '', '   ', 'Bad\u0007Name', 'Tab\tName', 'x'.repeat(MAX_NAME_CHARS + 1), 'Ünïcode-Hdr', 'ünïcode-hdr',
    // Swift counts grapheme clusters and treats Cf (zero width joiner) as a control character.
    'Zero\u200DWidth', 'e\u0301'.repeat(MAX_NAME_CHARS), 'e\u0301'.repeat(MAX_NAME_CHARS + 1),
    // Full case folding and canonical equivalence; Swift whitespace (incl. U+200B) is trimmed, separators split.
    'X-Straße', 'X-STRASSE', 'X-Caf\u00E9', 'X-Cafe\u0301', '\u200BX-Zwsp', 'X-Split-A;X-Split-B\nX-Split-C', '\u00A0X-Nbsp\t', 'X-\u2060Joiner',
    ...Array.from({ length: MAX_LIST + 20 }, (_, i) => `X-Extra-${i % (MAX_LIST + 10)}`),
  ],
  redactQueryParams: ['TOKEN', 'Tenant', 'tenant', 'straße', 'STRASSE'],
  redactBodyKeys: ['Password', 'pin', 'PIN'],
  includeBodies: true,
  windowMs: 999_999_999,
  redactCookies: false,
};
const recordingAll = { console: true, network: true, bodies: true };

function fixtures() {
  const policy = normalizePolicy(hostPolicy, recordingAll);
  const bundle = buildFittingBundle({
    page: {
      url: 'https://app.example.com/orders?access_token=x', title: 'Orders', userAgent: 'fixture', language: 'cs',
      geometry: { screenX: 100, screenY: 50, outerWidth: 1200, outerHeight: 800, innerWidth: 1200, innerHeight: 700, devicePixelRatio: 2, scrollX: 0, scrollY: 0 },
    },
    entries: [{ kind: 'console', time: 1, level: 'error', args: ['boom'], url: 'https://app.example.com/orders' }],
    network: [{ requestId: '1', tabId: 1, url: 'https://api.example.com/orders?token=y', method: 'GET', type: 'fetch', startTime: 1, endTime: 2, statusCode: 500 }],
    policy: normalizePolicy({}, recordingAll),
    extensionVersion: '0.0.0-fixture',
    now: 0,
  })!;
  return {
    'contract.json': {
      protocol: PROTOCOL_VERSION,
      windowTolerancePoints: WINDOW_TOLERANCE,
      maxListNames: MAX_LIST,
      maxNameChars: MAX_NAME_CHARS,
      captureErrorCodes: CAPTURE_ERROR_CODES,
    },
    'hello.json': extensionHello('0.0.0-fixture', 'Fixture/1.0'),
    'pong.json': pong('ping-1', true, true),
    'capture-result.json': captureResult('req-1', bundle),
    'capture-error.json': captureError('req-2', 'no-tab', 'No browser tab found.'),
    // The track is the hand-kept copy of ADR 0007 (record-track.json), so the Mac decodes the same shape.
    'record-result.json': recordResult('rec-1', JSON.parse(readFileSync(new URL('record-track.json', dir), 'utf8'))),
    // The input is the hand-kept copy of ADR 0013 (pages-timeline.json).
    'pages-bundle.json': timelineBundle(),
    'record-error.json': recordError('rec-2', 'disabled', 'Elements are turned off in the capture policy.'),
    'policy.json': { input: hostPolicy, recording: recordingAll, defaults: { redactHeaders: DEFAULT_POLICY.redactHeaders, redactQueryParams: DEFAULT_POLICY.redactQueryParams }, normalized: policy },
  };
}

test('docs/fixtures match the code (UPDATE_FIXTURES=1 regenerates them)', () => {
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(fixtures())) {
    const text = JSON.stringify(value, null, 2) + '\n';
    const url = new URL(name, dir);
    if (process.env.UPDATE_FIXTURES === '1') writeFileSync(url, text);
    assert.equal(readFileSync(url, 'utf8'), text, `${name} is stale: run UPDATE_FIXTURES=1 npm test`);
  }
});

test('policy lists follow the Mac rule: trimmed, case-insensitive, no control characters, limit after filtering', () => {
  const { normalized } = fixtures()['policy.json'];
  const headers = normalized.redactHeaders;
  assert.equal(headers.length, MAX_LIST, 'limit counts accepted names');
  assert.deepEqual(headers.slice(0, 11), ['X-Tenant', 'Ünïcode-Hdr', 'e\u0301'.repeat(MAX_NAME_CHARS), 'X-Straße', 'X-Caf\u00E9', 'X-Zwsp', 'X-Split-A', 'X-Split-B', 'X-Split-C', 'X-Nbsp', 'X-Extra-0']);
  assert.equal(new Set(headers.map((name) => name.toLowerCase())).size, headers.length, 'no duplicates in any case');
  const graphemes = (text: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
  assert(!headers.some((name) => /[\p{Cc}\p{Cf}]/u.test(name) || graphemes(name) > MAX_NAME_CHARS || name !== name.trim()));
  // Defaults stay first and are not repeated in another case.
  assert.deepEqual(normalized.redactQueryParams, [...DEFAULT_POLICY.redactQueryParams, 'Tenant', 'straße']);
  assert.deepEqual(normalized.redactBodyKeys, [...DEFAULT_POLICY.redactBodyKeys, 'pin']);
  assert.deepEqual(mergeNames(['a'], 'not a list'), ['a']);
  // Still only adds redaction.
  assert.equal(normalized.redactCookies, true);
  assert.equal(normalized.windowMs, 10 * 60_000);
});

test('host messages are parsed once; malformed ones are dropped', () => {
  assert.deepEqual(parseHostMessage(RUNNING_APP), { type: 'hello', host: { protocol: 1, appRunning: true, appVersion: '4.8.0', features: ['session'] } });
  assert.deepEqual(parseHostMessage({ type: 'hello', protocol: 1, app: { running: false } }), { type: 'hello', host: { protocol: 1, appRunning: false, features: [] } });
  // Apps before the offline hello did not send `running`.
  assert.equal((parseHostMessage({ type: 'hello', protocol: 1 }) as any).host.appRunning, true);
  for (const bad of [null, 'hello', [], { type: 'hello' }, { type: 'hello', protocol: '1' }, { type: 'hello', protocol: 0 }, { type: 'ping' }, { type: 'ping', id: 'x'.repeat(201) },
    { type: 'capture.request' }, { type: 'session.start', session: 1 }, { type: 'unknown', id: 'a' }]) {
    assert.equal(parseHostMessage(bad), undefined, JSON.stringify(bad));
  }
  const features = parseHostMessage({ type: 'hello', protocol: 1, features: ['session', 7, 'BAD feature', 'x'.repeat(50)] }) as any;
  assert.deepEqual(features.host.features, ['session']);
  assert.equal(hostCompatible({ protocol: 2, appRunning: true, features: [] }), false);
  assert.match(protocolMismatch({ protocol: 2, appRunning: true, features: [] }), /Update the extension/);
  assert.match(protocolMismatch({ protocol: 0.5 as number, appRunning: true, features: [] }), /Update the app/);
});

const status = (bg: Awaited<ReturnType<typeof loadBackground>>) =>
  new Promise<any>((resolve) => bg.chrome.runtime.onMessage.fire({ type: 'status' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));

test('only a hello with the same protocol connects; other messages before it are ignored', async () => {
  const app = { recordBodies: false, bufferMs: 300_000, mode: 'app', recordConsole: true, recordNetwork: true };
  const bg = await loadBackground({ settings: app, hostHello: false });
  await tick();
  bg.port.onMessage.fire({ type: 'ping', id: 'early' });
  await tick();
  assert(!bg.sent.some((m: any) => m.type === 'pong'), 'no pong before hello');
  assert.equal((await status(bg)).connected, false);

  bg.port.onMessage.fire({ ...RUNNING_APP, protocol: 2 });
  await tick();
  const mismatch = await status(bg);
  assert.equal(mismatch.connected, false);
  assert.match(mismatch.lastError, /newer bridge protocol \(2\)/);
  assert.equal(mismatch.recording, false);
  bg.port.onMessage.fire({ type: 'ping', id: 'after-mismatch' });
  await tick();
  assert(!bg.sent.some((m: any) => m.type === 'pong'), 'no pong to an incompatible host');

  bg.port.onMessage.fire(RUNNING_APP);
  await tick();
  bg.port.onMessage.fire({ type: 'ping', id: 'ok' });
  await tick();
  const connected = await status(bg);
  assert.equal(connected.connected, true);
  assert.equal(connected.lastError, undefined);
  assert.deepEqual(bg.sent.find((m: any) => m.type === 'pong'), pong('ok', true, true));
  assert.deepEqual(bg.sent[0], extensionHello(bg.sent[0].extensionVersion, bg.sent[0].browser));
});

test('redaction compares names like the dedup: a dropped duplicate still redacts its spelling', () => {
  const policy = normalizePolicy({ includeBodies: true, redactQueryParams: ['straße', 'STRASSE', 'Caf\u00E9', 'Cafe\u0301'], redactHeaders: ['X-Straße'], redactBodyKeys: ['Caf\u00E9'] }, recordingAll);
  const url = redactUrl('https://app.example.com/?STRASSE=secret1&cafe%CC%81=secret2', policy);
  assert.doesNotMatch(url, /secret/);
  assert.equal(redactHeaders([{ name: 'X-STRASSE', value: 'secret3' }], policy)[0].value, '[redacted]');
  assert.doesNotMatch(redactBody(JSON.stringify({ 'Cafe\u0301': 'secret4' }), policy, false, 'application/json').text ?? '', /secret/);
});

test('a padded policy name still redacts the padded parameter and key (names compare trimmed)', () => {
  const policy = normalizePolicy({ includeBodies: true, redactQueryParams: [' customer '], redactBodyKeys: [' customer '] }, recordingAll);
  assert(policy.redactQueryParams.includes('customer'));
  assert.doesNotMatch(redactUrl('https://app.example.com/?%20customer%20=alice', policy), /alice/);
  assert.doesNotMatch(redactBody(JSON.stringify({ ' customer ': 'alice' }), policy, false, 'application/json').text ?? '', /alice/);
});

test('a capture reply goes only to the connection that asked; reconnect starts unknown', async () => {
  const app = { recordBodies: false, bufferMs: 300_000, mode: 'app', recordConsole: true, recordNetwork: true };
  const bg = await loadBackground({ settings: app });
  bg.port.onMessage.fire({ type: 'capture.request', id: 'stale' });
  bg.port.onMessage.fire({ ...RUNNING_APP, protocol: 2 });
  await tick(100);
  assert(!bg.sent.some((m: any) => m.id === 'stale'), 'no reply after the host turned incompatible');
  const notice = await status(bg);
  assert.equal(notice.protocolNotice, 'extension');
  bg.port.onDisconnect.fire();
  await tick();
  assert.equal((await status(bg)).protocolNotice, undefined, 'a lost host does not keep the update notice');

  bg.port.onMessage.fire(RUNNING_APP);
  await tick();
  assert.equal((await status(bg)).connected, true);
  await new Promise((resolve) => bg.chrome.runtime.onMessage.fire({ type: 'reconnect' }, { id: 'ext', url: 'chrome-extension://ext/popup.html' }, resolve));
  await tick();
  const fresh = await status(bg);
  assert.equal(fresh.connected, false);
  assert.equal(fresh.recording, false);
  const before = bg.sent.length;
  bg.port.onMessage.fire({ type: 'ping', id: 'after-reconnect' });
  await tick();
  assert(!bg.sent.slice(before).some((m: any) => m.type === 'pong'), 'no pong before the new hello');
});

test('window bounds match within 8 points on each edge, 9 points is another window (Mac BridgeContractTests)', async () => {
  assert.equal(WINDOW_TOLERANCE, 8);
  const target = { id: 1, focused: false, left: 100, top: 50, width: 1200, height: 800,
    tabs: [{ id: 10, windowId: 1, active: true, url: 'https://target.example.com/', title: 'Target' }] };
  // Fallback without a bounds match: the focused window, so a miss is visible as a different page.
  const other = { id: 2, focused: true, left: 2000, top: 0, width: 800, height: 600,
    tabs: [{ id: 20, windowId: 2, active: true, url: 'https://other.example.com/', title: 'Other' }] };
  const bg = await loadBackground({ settings: { console: true, network: true, bodies: false }, windows: [target, other] });
  const base = { x: 100, y: 50, width: 1200, height: 800 };
  let id = 0;
  const pageFor = async (bounds: typeof base) =>
    (await bg.request({ type: 'capture.request', id: String(++id), target: { windowBounds: bounds } })).bundle.page.url;
  for (const key of ['x', 'y', 'width', 'height'] as const) for (const sign of [1, -1]) {
    assert.equal(await pageFor({ ...base, [key]: base[key] + sign * 8 }), 'https://target.example.com/', `${key} ${sign * 8}`);
    assert.equal(await pageFor({ ...base, [key]: base[key] + sign * 9 }), 'https://other.example.com/', `${key} ${sign * 9}`);
  }
});
