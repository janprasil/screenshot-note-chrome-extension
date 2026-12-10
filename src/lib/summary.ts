import { pairPageRequests, siteOf } from './har.ts';
import { redactUrl, redactUrlsInText } from './redact.ts';
import type { CapturePolicy, CaptureSummary, ConsoleEntry, ErrorEntry, NetworkEntry, PageRequestEntry } from './types.ts';

const MAX_FAILED = 20;

function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin + '/';
  } catch {
    return '';
  }
}

export function summarize(
  logs: (ConsoleEntry | ErrorEntry)[],
  network: NetworkEntry[],
  pageRequests: PageRequestEntry[],
  policy: CapturePolicy,
  pageUrl = '',
): CaptureSummary {
  const failed: CaptureSummary['failedRequests'] = [];
  const pageSite = siteOf(pageUrl);
  for (const entry of network) {
    if ((entry.statusCode ?? 0) >= 400 || entry.error) {
      // Another site's request keeps only its origin, like in the HAR.
      if (pageSite === undefined || siteOf(entry.url) !== pageSite) {
        failed.push({ method: entry.method, url: originOf(entry.url), status: entry.statusCode });
        continue;
      }
      failed.push({ method: entry.method, url: redactUrl(entry.url, policy), status: entry.statusCode, error: entry.error && redactUrlsInText(entry.error, policy) });
    }
  }
  const seen = new Set(network.map((entry) => `${entry.method} ${entry.url}`));
  for (const entry of pageRequests) {
    if (seen.has(`${entry.method} ${entry.url}`)) continue;
    if ((entry.status ?? 0) >= 400 || entry.error) {
      if (pageSite === undefined || siteOf(entry.url) !== pageSite) {
        failed.push({ method: entry.method, url: originOf(entry.url), status: entry.status });
        continue;
      }
      failed.push({ method: entry.method, url: redactUrl(entry.url, policy), status: entry.status, error: entry.error && redactUrlsInText(entry.error, policy) });
    }
  }
  return {
    consoleErrors: logs.filter((entry) => entry.kind === 'console' && entry.level === 'error').length,
    consoleWarnings: logs.filter((entry) => entry.kind === 'console' && entry.level === 'warn').length,
    uncaughtErrors: logs.filter((entry) => entry.kind === 'error').length,
    failedRequests: failed.slice(-MAX_FAILED),
    // Requests seen only by the page recorder (for example served by a service worker) count too.
    requestCount: network.length + pageRequests.length - pairPageRequests(network, pageRequests).size,
  };
}
