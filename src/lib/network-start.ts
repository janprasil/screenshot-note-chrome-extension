/** Minimal webRequest record fields the cutoff needs. */
export interface NetworkTiming {
  requestId: string;
  type?: string;
  startTime: number;
}

// Tolerance between the content script start and the document request.
const ANCHOR_TOLERANCE_MS = 1_000;
// Tolerance for a page restored from the back/forward cache.
const RESTORE_SLACK_MS = 50;

/**
 * Start of the current page's network records (webRequest clock).
 * documentStart: Date.now() when the content script started or the page was restored.
 * The cutoff is the document request (with its redirect chain), so the page and webRequest clocks need not agree.
 */
export function networkStart(entries: NetworkTiming[], documentStart: unknown, restored = false): number {
  if (typeof documentStart !== 'number' || !Number.isFinite(documentStart)) return -Infinity;
  // A restored page made no new document request; everything since the restore belongs to it.
  if (restored) return documentStart - RESTORE_SLACK_MS;
  let anchor: NetworkTiming | undefined;
  for (const entry of entries) {
    if (entry.type !== 'main_frame' || entry.startTime > documentStart + ANCHOR_TOLERANCE_MS) continue;
    if (!anchor || entry.startTime >= anchor.startTime) anchor = entry;
  }
  if (!anchor) return documentStart - ANCHOR_TOLERANCE_MS;
  // Redirects keep the request id; the chain starts at its first record.
  let start = anchor.startTime;
  for (const entry of entries) if (entry.requestId === anchor.requestId && entry.startTime < start) start = entry.startTime;
  return start;
}
