/** Minimal webRequest record fields the cutoff needs. */
export interface NetworkTiming {
  requestId: string;
  type?: string;
  startTime: number;
  statusCode?: number;
  error?: string;
}

// The document request starts before the content script; a small tolerance covers timer rounding.
const ANCHOR_TOLERANCE_MS = 100;
// Fallback window when no document request is that close.
const FALLBACK_TOLERANCE_MS = 1_000;
// Tolerance for a page restored from the back/forward cache.
const RESTORE_SLACK_MS = 50;

/** The request that loaded the document whose content script started at documentStart. */
export function documentRequest<T extends NetworkTiming>(entries: T[], documentStart: number): T | undefined {
  // Failed and empty (204, 205) document requests never replaced the page.
  const documents = entries.filter((entry) => entry.type === 'main_frame' && !entry.error && entry.statusCode !== 204 && entry.statusCode !== 205);
  const newest = (limit: number) => documents.reduce<T | undefined>(
    (best, entry) => (entry.startTime <= limit && (!best || entry.startTime >= best.startTime) ? entry : best), undefined);
  return newest(documentStart + ANCHOR_TOLERANCE_MS) ?? newest(documentStart + FALLBACK_TOLERANCE_MS);
}

/**
 * Start of the current page's network records (webRequest clock).
 * documentStart: Date.now() when the content script started or the page was restored.
 * The cutoff is the document request (with its redirect chain), so the page and webRequest clocks need not agree.
 */
export function networkStart(entries: NetworkTiming[], documentStart: unknown, restored = false): number {
  if (typeof documentStart !== 'number' || !Number.isFinite(documentStart)) return -Infinity;
  // A restored page made no new document request; everything since the restore belongs to it.
  if (restored) return documentStart - RESTORE_SLACK_MS;
  const anchor = documentRequest(entries, documentStart);
  if (!anchor) return documentStart - FALLBACK_TOLERANCE_MS;
  // Redirects keep the request id; the chain starts at its first record.
  let start = anchor.startTime;
  for (const entry of entries) if (entry.requestId === anchor.requestId && entry.startTime < start) start = entry.startTime;
  return start;
}
