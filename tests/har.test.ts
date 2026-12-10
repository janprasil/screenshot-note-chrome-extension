import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../src/lib/defaults.ts';
import { buildHar } from '../src/lib/har.ts';
import { REDACTED } from '../src/lib/redact.ts';
import type { NetworkEntry, PageRequestEntry } from '../src/lib/types.ts';

const network: NetworkEntry[] = [
  {
    requestId: '1', tabId: 1, url: 'https://api.example.com/users?token=abc', method: 'POST', type: 'xmlhttprequest',
    startTime: 1_000, endTime: 1_250, statusCode: 500, statusLine: 'HTTP/1.1 500 Internal Server Error',
    requestHeaders: [{ name: 'Cookie', value: 'sid=1' }, { name: 'Content-Type', value: 'application/json' }],
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Set-Cookie', value: 'sid=2; Path=/' }],
  },
];
const page: PageRequestEntry[] = [
  { kind: 'request', time: 1_010, api: 'fetch', method: 'POST', url: 'https://api.example.com/users?token=abc', status: 500, requestBody: '{"password":"x","name":"a"}', responseBody: '{"error":"boom"}' },
  { kind: 'request', time: 2_000, api: 'fetch', method: 'GET', url: 'https://sw.example.com/cached', status: 200 },
];

test('HAR merges page bodies into webRequest entries and redacts', () => {
  const har = buildHar({ network, pageRequests: page, pageUrl: 'https://example.com', pageTitle: 'T', extensionVersion: '0.1.0', policy: { ...DEFAULT_POLICY, includeBodies: true } }) as any;
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 2);
  const [entry, pageOnly] = har.log.entries;
  assert.equal(entry.time, 250);
  assert.equal(entry.response.status, 500);
  assert.equal(entry.response.statusText, 'Internal Server Error');
  assert.equal(entry.request.httpVersion, 'HTTP/1.1');
  assert.match(entry.request.url, /token=%5Bredacted%5D/);
  assert.deepEqual(entry.request.cookies, [{ name: 'sid', value: REDACTED }]);
  assert.deepEqual(entry.response.cookies, [{ name: 'sid', value: REDACTED }]);
  assert.equal(entry.request.postData.text, `{"password":"${REDACTED}","name":"a"}`);
  assert.equal(entry.response.content.text, '{"error":"boom"}');
  assert.equal(pageOnly._source, 'page');
});

test('HAR omits bodies when the policy says so', () => {
  const har = buildHar({ network, pageRequests: page, pageUrl: 'https://example.com', pageTitle: 'T', extensionVersion: '0.1.0', policy: DEFAULT_POLICY }) as any;
  assert.equal(har.log.entries[0].request.postData, undefined);
  assert.equal(har.log.entries[0].response.content.text, undefined);
});

test('another site keeps only method, origin, type, status and timing', () => {
  const crossSite: NetworkEntry[] = [
    {
      requestId: '9', tabId: 1, url: 'https://accounts.other.test/users/jana?x=1', method: 'GET', type: 'image',
      startTime: 1_000, endTime: 1_100, statusCode: 302, statusLine: 'HTTP/1.1 302 Found', ip: '203.0.113.9',
      requestHeaders: [{ name: 'Accept', value: 'image/*' }],
      responseHeaders: [{ name: 'Location', value: '/login?next=/users/jana' }, { name: 'X-User-Id', value: '42' }],
    },
    { requestId: '10', tabId: 1, url: 'https://api.example.co.uk/v1', method: 'GET', type: 'xmlhttprequest', startTime: 1_200, endTime: 1_300, statusCode: 200, responseHeaders: [{ name: 'X-Trace', value: 't' }] },
  ];
  const har = buildHar({ network: crossSite, pageRequests: [], pageUrl: 'https://www.example.co.uk/app', pageTitle: 'T', extensionVersion: '0.1.0', policy: DEFAULT_POLICY }) as any;
  const [other, own] = har.log.entries;
  assert.equal(other.request.url, 'https://accounts.other.test/');
  assert.equal(other.response.status, 302);
  assert.deepEqual(other.response.headers, []);
  assert.deepEqual(other.request.headers, []);
  assert.equal(other.response.redirectURL, '');
  assert.equal(other.serverIPAddress, undefined);
  assert.equal(other._resourceType, 'image');
  assert.equal(own.response.headers[0].value, 't');
});

test("a page's own record of another site's request is not listed again in full", () => {
  const network: NetworkEntry[] = [{ requestId: '1', tabId: 1, url: 'https://api.other.com/v1/login?x=1', method: 'POST', type: 'xmlhttprequest', startTime: 1_000, endTime: 1_100, statusCode: 200 }];
  const pages: PageRequestEntry[] = [
    { kind: 'request', time: 1_005, api: 'fetch', method: 'POST', url: 'https://api.other.com/v1/login?x=1', status: 200, requestBody: '{"a":1}' },
    { kind: 'request', time: 2_000, api: 'fetch', method: 'GET', url: 'https://sw.other.com/cached/path', status: 200 },
  ];
  const har = buildHar({ network, pageRequests: pages, pageUrl: 'https://app.example.com/', pageTitle: 'T', extensionVersion: '0.1.0', policy: { ...DEFAULT_POLICY, includeBodies: true } }) as any;
  assert.deepEqual(har.log.entries.map((entry: any) => entry.request.url), ['https://api.other.com/', 'https://sw.other.com/']);
});
