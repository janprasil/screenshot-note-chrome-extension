import { pairPageRequests, siteOf } from './har.ts';
import { redactUrl, redactUrlsInText } from './redact.ts';
import type { CapturePolicy, CaptureSummary, ConsoleEntry, ErrorEntry, NetworkEntry, PageRequestEntry, PageSummary } from './types.ts';

const MAX_FAILED = 20;

function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin + '/';
  } catch {
    return '';
  }
}

type Failed = CaptureSummary['failedRequests'][number];

/** The counts of one page and its failed requests with their time. */
export function summarizePage(
  logs: (ConsoleEntry | ErrorEntry)[],
  network: NetworkEntry[],
  pageRequests: PageRequestEntry[],
  policy: CapturePolicy,
  pageUrl = '',
): { counts: PageSummary; failed: { time: number; request: Failed }[] } {
  const failed: { time: number; request: Failed }[] = [];
  const pageSite = siteOf(pageUrl);
  for (const entry of network) {
    if ((entry.statusCode ?? 0) >= 400 || entry.error) {
      // Another site's request keeps only its origin, like in the HAR.
      if (pageSite === undefined || siteOf(entry.url) !== pageSite) {
        failed.push({ time: entry.startTime, request: { method: entry.method, url: originOf(entry.url), status: entry.statusCode } });
        continue;
      }
      failed.push({ time: entry.startTime, request: { method: entry.method, url: redactUrl(entry.url, policy), status: entry.statusCode, error: entry.error && redactUrlsInText(entry.error, policy) } });
    }
  }
  const seen = new Set(network.map((entry) => `${entry.method} ${entry.url}`));
  for (const entry of pageRequests) {
    if (seen.has(`${entry.method} ${entry.url}`)) continue;
    if ((entry.status ?? 0) >= 400 || entry.error) {
      if (pageSite === undefined || siteOf(entry.url) !== pageSite) {
        failed.push({ time: entry.time, request: { method: entry.method, url: originOf(entry.url), status: entry.status } });
        continue;
      }
      failed.push({ time: entry.time, request: { method: entry.method, url: redactUrl(entry.url, policy), status: entry.status, error: entry.error && redactUrlsInText(entry.error, policy) } });
    }
  }
  const counts = {
    consoleErrors: logs.filter((entry) => entry.kind === 'console' && entry.level === 'error').length,
    consoleWarnings: logs.filter((entry) => entry.kind === 'console' && entry.level === 'warn').length,
    uncaughtErrors: logs.filter((entry) => entry.kind === 'error').length,
    failedCount: failed.length,
    // Requests seen only by the page recorder (for example served by a service worker) count too.
    requestCount: network.length + pageRequests.length - pairPageRequests(network, pageRequests).size,
  };
  return { counts, failed };
}

export function summarize(...input: Parameters<typeof summarizePage>): CaptureSummary {
  return sumPages([summarizePage(...input)]);
}

/** The sum over the pages of a video, with the newest failed requests of all of them. */
export function sumPages(pages: ReturnType<typeof summarizePage>[]): CaptureSummary {
  const sum = (key: keyof PageSummary) => pages.reduce((total, { counts }) => total + counts[key], 0);
  const failed = pages.flatMap((page) => page.failed).sort((a, b) => a.time - b.time);
  return {
    consoleErrors: sum('consoleErrors'),
    consoleWarnings: sum('consoleWarnings'),
    uncaughtErrors: sum('uncaughtErrors'),
    failedRequests: failed.slice(-MAX_FAILED).map(({ request }) => request),
    requestCount: sum('requestCount'),
  };
}
