import { isCookieHeader, redactBody, redactHeaders, redactUrl, redactUrlsInText } from './redact.ts';
import type { CapturePolicy, Header, NetworkEntry, PageRequestEntry } from './types.ts';

const MATCH_WINDOW_MS = 3_000;

interface HarInput {
  network: NetworkEntry[];
  pageRequests: PageRequestEntry[];
  pageUrl: string;
  pageTitle: string;
  extensionVersion: string;
  policy: CapturePolicy;
}

type PageHarInput = Omit<HarInput, 'extensionVersion'> & { pageId: string; startedAt?: number };

/** Builds HAR 1.2 from webRequest data and page-level fetch/XHR records. */
export function buildHar({ extensionVersion, ...input }: HarInput): unknown {
  return harOf(extensionVersion, [{ ...input, pageId: 'page_1' }]);
}

/** HAR with one page per item; another site is judged by the page the request belongs to. */
export function harOf(extensionVersion: string, inputs: PageHarInput[]): { log: { pages: unknown[]; entries: unknown[] } & Record<string, unknown> } {
  const pages = inputs.map(harPage);
  return {
    log: {
      version: '1.2',
      creator: { name: 'Screenshot Note', version: extensionVersion },
      pages: pages.map(({ page }) => page),
      entries: pages.flatMap(({ entries }) => entries).sort((a, b) => a.startedDateTime.localeCompare(b.startedDateTime)),
    },
  };
}

function harPage(input: PageHarInput) {
  const { policy, pageId } = input;
  const used = new Set<PageRequestEntry>();
  const sorted = input.network.slice().sort((a, b) => a.startTime - b.startTime);
  const pageSite = siteOf(input.pageUrl);

  // A broken entry is skipped; it must not break the whole HAR.
  const entries: { startedDateTime: string }[] = [];
  for (const entry of sorted) {
    // Another site's response is something the page itself cannot read; only basics go out.
    if (pageSite === undefined || siteOf(entry.url) !== pageSite) {
      // The page's own record of the same request is consumed too, so it is not listed again in full.
      matchPageRequest(entry, input.pageRequests, used);
      try {
        entries.push(crossSiteEntry(entry, pageId));
      } catch {
        // Skip.
      }
      continue;
    }
    const page = matchPageRequest(entry, input.pageRequests, used);
    try {
      entries.push(toHarEntry(entry, page, pageId, policy));
    } catch {
      // A broken page entry must not break the webRequest entry.
      if (page) used.delete(page);
      try {
        entries.push(toHarEntry(entry, undefined, pageId, policy));
      } catch {
        // Skip.
      }
    }
  }
  for (const page of input.pageRequests) {
    if (used.has(page)) continue;
    if (pageSite === undefined || siteOf(page.url) !== pageSite) {
      try {
        entries.push(crossSiteEntry(pageAsNetwork(page), pageId));
      } catch {
        // Skip.
      }
      continue;
    }
    try {
      entries.push(pageOnlyEntry(page, pageId, policy));
    } catch {
      // Skip.
    }
  }
  const page = {
    startedDateTime: new Date(input.startedAt ?? sorted[0]?.startTime ?? Date.now()).toISOString(),
    id: pageId,
    title: redactUrl(input.pageUrl, policy),
    pageTimings: {},
    _title: input.pageTitle,
  };
  return { page, entries };
}

/** Pairs webRequest entries with page entries the same way as the HAR does. */
export function pairPageRequests(network: NetworkEntry[], pages: PageRequestEntry[]): Map<NetworkEntry, PageRequestEntry> {
  const used = new Set<PageRequestEntry>();
  const pairs = new Map<NetworkEntry, PageRequestEntry>();
  for (const entry of network.slice().sort((a, b) => a.startTime - b.startTime)) {
    const page = matchPageRequest(entry, pages, used);
    if (page) pairs.set(entry, page);
  }
  return pairs;
}

function matchPageRequest(entry: NetworkEntry, pages: PageRequestEntry[], used: Set<PageRequestEntry>) {
  if (entry.type !== 'xmlhttprequest' && entry.type !== 'fetch' && entry.type !== 'other') return undefined;
  let best: PageRequestEntry | undefined;
  let bestDelta = Infinity;
  for (const page of pages) {
    // The time decides first: a long video has thousands of requests and the rest is slower. An invalid time never passes.
    const delta = Math.abs(page.time - entry.startTime);
    if (!(delta < MATCH_WINDOW_MS && delta < bestDelta) || used.has(page)) continue;
    if (typeof page.method !== 'string' || typeof page.url !== 'string') continue;
    if (page.method.toUpperCase() !== entry.method.toUpperCase() || !sameUrl(page.url, entry.url)) continue;
    best = page;
    bestDelta = delta;
  }
  if (best) used.add(best);
  return best;
}

function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function toHarEntry(entry: NetworkEntry, page: PageRequestEntry | undefined, pageId: string, policy: CapturePolicy) {
  const url = redactUrl(entry.url, policy);
  const requestHeaders = redactHeaders(entry.requestHeaders, policy);
  const responseHeaders = redactHeaders(entry.responseHeaders, policy);
  const time = entry.endTime ? Math.max(0, entry.endTime - entry.startTime) : -1;
  const mimeType = headerValue(entry.responseHeaders, 'content-type') ?? page?.responseType ?? '';
  const requestBody = redactBody(page?.requestBody ?? entry.requestBody, policy, false, headerValue(entry.requestHeaders, 'content-type'));
  const responseBody = redactBody(page?.responseBody, policy, page?.truncated, mimeType);
  const status = entry.statusCode ?? page?.status ?? 0;

  return {
    pageref: pageId,
    startedDateTime: new Date(entry.startTime).toISOString(),
    time,
    request: {
      method: entry.method,
      url,
      httpVersion: httpVersion(entry.statusLine),
      cookies: cookiesFrom(requestHeaders, 'cookie'),
      headers: requestHeaders,
      queryString: queryString(url),
      headersSize: -1,
      bodySize: requestBody.text ? requestBody.text.length : 0,
      ...(requestBody.text !== undefined
        ? { postData: { mimeType: headerValue(entry.requestHeaders, 'content-type') ?? '', text: requestBody.text } }
        : {}),
    },
    response: {
      status,
      statusText: statusText(entry.statusLine),
      httpVersion: httpVersion(entry.statusLine),
      cookies: cookiesFrom(responseHeaders, 'set-cookie'),
      headers: responseHeaders,
      content: {
        size: responseBody.text ? responseBody.text.length : 0,
        mimeType,
        ...(responseBody.text !== undefined ? { text: responseBody.text } : {}),
      },
      // Headers are already redacted, including Location.
      redirectURL: headerValue(responseHeaders, 'location') ?? '',
      headersSize: -1,
      bodySize: -1,
      ...(entry.error ? { _error: redactUrlsInText(entry.error, policy) } : {}),
    },
    cache: {},
    timings: { send: 0, wait: Math.max(0, time), receive: 0 },
    serverIPAddress: entry.ip,
    _resourceType: entry.type,
    _initiator: entry.initiator,
    _fromCache: entry.fromCache ?? false,
    _truncated: requestBody.truncated || responseBody.truncated || page?.truncated || undefined,
  };
}

// Second-level labels under a country code that act as a public suffix (example.co.uk).
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'gv', 'mil']);

/** Approximate registrable domain (eTLD+1) of a URL; undefined for non-HTTP URLs. */
export function siteOf(url: string): string | undefined {
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  const take = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-take).join('.');
}

function pageAsNetwork(page: PageRequestEntry): NetworkEntry {
  return { requestId: '', tabId: -1, url: page.url, method: page.method, type: page.api === 'xhr' ? 'xmlhttprequest' : 'fetch',
    startTime: page.time, endTime: page.durationMs !== undefined ? page.time + page.durationMs : undefined, statusCode: page.status, error: page.error } as NetworkEntry;
}

/** Cross-site request: method, origin, type, status and timing only. */
function crossSiteEntry(entry: NetworkEntry, pageId: string) {
  let origin = '';
  try {
    origin = new URL(entry.url).origin;
  } catch {
    // Unparsable URL stays empty.
  }
  const time = entry.endTime ? Math.max(0, entry.endTime - entry.startTime) : -1;
  return {
    pageref: pageId,
    startedDateTime: new Date(entry.startTime).toISOString(),
    time,
    request: { method: entry.method, url: origin === 'null' || !origin ? '' : origin + '/', httpVersion: '', cookies: [], headers: [], queryString: [], headersSize: -1, bodySize: 0 },
    response: {
      status: entry.statusCode ?? 0,
      statusText: '',
      httpVersion: '',
      cookies: [],
      headers: [],
      content: { size: 0, mimeType: '' },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
      ...(entry.error ? { _error: entry.error.replace(/\S*:\/\/\S*/g, '[url]') } : {}),
    },
    cache: {},
    timings: { send: 0, wait: Math.max(0, time), receive: 0 },
    _resourceType: entry.type,
    _crossSite: true,
  };
}

/** Requests seen only by the page wrapper, e.g. ones served by a service worker. */
function pageOnlyEntry(page: PageRequestEntry, pageId: string, policy: CapturePolicy) {
  const url = redactUrl(page.url, policy);
  const requestBody = redactBody(page.requestBody, policy);
  const responseBody = redactBody(page.responseBody, policy, page.truncated, page.responseType);
  return {
    pageref: pageId,
    startedDateTime: new Date(page.time).toISOString(),
    time: page.durationMs ?? -1,
    request: {
      method: page.method,
      url,
      httpVersion: '',
      cookies: [],
      headers: [],
      queryString: queryString(url),
      headersSize: -1,
      bodySize: requestBody.text ? requestBody.text.length : 0,
      ...(requestBody.text !== undefined ? { postData: { mimeType: '', text: requestBody.text } } : {}),
    },
    response: {
      status: page.status ?? 0,
      statusText: '',
      httpVersion: '',
      cookies: [],
      headers: [],
      content: {
        size: responseBody.text ? responseBody.text.length : 0,
        mimeType: page.responseType ?? '',
        ...(responseBody.text !== undefined ? { text: responseBody.text } : {}),
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
      ...(page.error ? { _error: redactUrlsInText(page.error, policy) } : {}),
    },
    cache: {},
    timings: { send: 0, wait: Math.max(0, page.durationMs ?? 0), receive: 0 },
    _resourceType: page.api,
    _source: 'page',
  };
}

function headerValue(headers: Header[] | undefined, name: string): string | undefined {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value;
}

function cookiesFrom(headers: Header[], name: 'cookie' | 'set-cookie') {
  const cookies: { name: string; value: string }[] = [];
  for (const header of headers) {
    if (!isCookieHeader(header.name) || header.name.toLowerCase() !== name) continue;
    const parts = name === 'cookie' ? header.value.split(';') : header.value.split('\n').map((line) => line.split(';')[0]);
    for (const part of parts) {
      const index = part.indexOf('=');
      if (index > 0) cookies.push({ name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() });
    }
  }
  return cookies;
}

function queryString(url: string) {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function httpVersion(statusLine: string | undefined): string {
  return statusLine?.split(' ')[0] ?? '';
}

function statusText(statusLine: string | undefined): string {
  return statusLine?.split(' ').slice(2).join(' ') ?? '';
}
