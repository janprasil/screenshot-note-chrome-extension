import { buildHar, harOf, pairPageRequests } from './har.ts';
import { sumPages, summarize, summarizePage } from './summary.ts';
import { BODY_TOO_LARGE, redactBody, redactSecretsInText, redactUrl } from './redact.ts';
import type {
  CaptureBundle,
  CapturePolicy,
  ConsoleEntry,
  ElementInfo,
  ErrorEntry,
  NetworkEntry,
  PageEntry,
  PageInfo,
  PageRequestEntry,
  RecordedPage,
} from './types.ts';

export interface BundleInput {
  page: PageInfo;
  entries: (PageEntry & { pageref?: string })[];
  elements?: ElementInfo[];
  network: (NetworkEntry & { pageref?: string })[];
  /** A video with known pages: every entry has a `pageref` to one of them. */
  video?: { recording: NonNullable<CaptureBundle['recording']>; pages: RecordedPage[]; dropped: number };
  policy: CapturePolicy;
  extensionVersion: string;
  now?: number;
}

/** What describes the full data also in a reduced bundle. */
type Summaries = Pick<CaptureBundle, 'summary' | 'pages'>;

/** Assembles the context bundle; all redaction happens here, right before it leaves the browser. */
export function buildBundle(input: BundleInput, full?: Summaries): CaptureBundle {
  const { policy } = input;
  const logs = input.entries.filter((entry): entry is ConsoleEntry | ErrorEntry => entry.kind !== 'request');
  const pageRequests = input.entries.filter((entry): entry is PageRequestEntry => entry.kind === 'request');
  const network = policy.includeNetwork ? input.network : [];
  const { video } = input;
  const own = video && { logs: byPage(policy.includeConsole ? logs : []), network: byPage(network), pageRequests: byPage(policy.includeNetwork ? pageRequests : []) };
  const pages = own && video.pages.map((page) => ({
    page, logs: own.logs.get(page.id) ?? [], network: own.network.get(page.id) ?? [], pageRequests: own.pageRequests.get(page.id) ?? [],
  }));
  const summaries = full ? undefined : pages?.map(({ page, logs, network, pageRequests }) => summarizePage(logs, network, pageRequests, policy, page.url));

  const bundle: CaptureBundle = {
    format: 'screenshot-note-context',
    version: 1,
    capturedAt: new Date(input.now ?? Date.now()).toISOString(),
    extensionVersion: input.extensionVersion,
    page: { ...input.page, url: redactUrl(input.page.url, policy) },
    policy,
    ...(video && pages ? {
      recording: video.recording,
      pages: full?.pages ?? pages.map(({ page }, i) => ({ ...page, url: redactUrl(page.url, policy), summary: summaries![i].counts })),
    } : {}),
    summary: full?.summary ?? (summaries ? sumPages(summaries) : summarize(policy.includeConsole ? logs : [], network, policy.includeNetwork ? pageRequests : [], policy, input.page.url)),
    console: policy.includeConsole ? logs.map((entry) => redactLogUrls(entry, policy)) : [],
  };
  if (policy.includeNetwork) {
    bundle.har = video && pages
      ? harOf(input.extensionVersion, pages.map(({ page, network, pageRequests }) => ({
          network, pageRequests, pageUrl: page.url, pageTitle: page.title, policy, pageId: page.id, startedAt: video.recording.startedAt + page.visible[0][0],
        })))
      : buildHar({
          network,
          pageRequests,
          pageUrl: input.page.url,
          pageTitle: input.page.title,
          extensionVersion: input.extensionVersion,
          policy,
        });
  }
  if (policy.includeElements && input.elements) {
    // The accessible name is page text too, so it is omitted without texts.
    bundle.elements = policy.includeElementText ? input.elements : input.elements.map(({ text: _text, name: _name, ...rest }) => rest);
  }
  return bundle;
}

function byPage<T extends object>(list: (T & { pageref?: string })[]): Map<string | undefined, T[]> {
  const pages = new Map<string | undefined, T[]>();
  for (const entry of list) {
    const own = pages.get(entry.pageref);
    if (own) own.push(entry);
    else pages.set(entry.pageref, [entry]);
  }
  return pages;
}

function redactLogUrls<T extends ConsoleEntry | ErrorEntry>(entry: T, policy: CapturePolicy): T {
  const copy = { ...entry, url: redactUrl(entry.url, policy) };
  // A stack starts with `Name: message`, so it gets the same redaction as the message.
  if (copy.stack) copy.stack = redactSecretsInText(copy.stack, policy);
  if (copy.kind === 'console') copy.args = copy.args.map((arg) => redactSecretsInText(arg, policy));
  if (copy.kind === 'error') {
    if (copy.source) copy.source = redactUrl(copy.source, policy);
    copy.message = redactSecretsInText(copy.message, policy);
  }
  return copy;
}

/** Hard bundle size cap in UTF-8 bytes. */
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

const encoder = new TextEncoder();
const TRIMMED_RESERVE = 256;

export function bundleBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/**
 * Builds a bundle that fits the limit. Drops bodies first, then the oldest
 * network and console entries by a shared time cutoff, and elements last.
 * The summary always describes the full data. Returns undefined when even an empty bundle does not fit.
 */
export function buildFittingBundle(input: BundleInput, limit = MAX_BUNDLE_BYTES): CaptureBundle | undefined {
  const bundle = fittingBundle(input, limit), pages = input.video?.dropped;
  return bundle && pages ? { ...bundle, trimmed: { ...(bundle.trimmed ?? { bodies: false, network: 0, console: 0, elements: 0 }), pages } } : bundle;
}

function fittingBundle(input: BundleInput, limit: number): CaptureBundle | undefined {
  const full = buildBundle(input);
  let size = bundleBytes(full);
  if (size <= (input.video?.dropped ? limit - TRIMMED_RESERVE : limit)) return full;
  // Reserve for the `trimmed` metadata, added after measuring.
  const maxBytes = limit - TRIMMED_RESERVE;
  const trimmed = { bodies: input.policy.includeBodies, network: 0, console: 0, elements: 0 };
  const base: BundleInput = { ...input, policy: { ...input.policy, includeBodies: false } };
  if (input.policy.includeBodies) {
    const partial = dropLargestBodies(input, full, size, maxBytes);
    if (partial) return { ...partial.bundle, trimmed: { ...trimmed, bodies: false, largeBodies: partial.dropped } };
    const bundle = buildBundle(base, full);
    size = bundleBytes(bundle);
    if (size <= maxBytes) return { ...bundle, trimmed };
  }

  // Size without network and console entries; if it does not fit, elements are dropped.
  const empty: BundleInput = { ...base, network: [], entries: [] };
  let elements = base.elements;
  let fixed = bundleBytes(buildBundle(empty, full));
  while (fixed > maxBytes && elements && elements.length > 0) {
    elements = elements.slice(0, Math.floor(elements.length / 2));
    fixed = bundleBytes(buildBundle({ ...empty, elements }, full));
  }
  if (fixed > maxBytes) return undefined;

  // Entries from the newest, with an estimate of their share of the bundle size.
  // On equal time the buffer order decides; later is newer.
  const items: { time: number; order: number; size: number; value: object }[] = [
    ...base.network.map((entry, order) => ({ time: entry.startTime, order, size: bundleBytes(entry), value: entry })),
    ...base.entries.map((entry, order) => ({ time: entry.time, order, size: bundleBytes(entry), value: entry })),
  ].sort((a, b) => b.time - a.time || b.order - a.order);
  const rawTotal = items.reduce((sum, item) => sum + item.size, 0);
  const scale = rawTotal > 0 ? Math.max(1, (size - fixed) / rawTotal) : 1;
  let budget = ((maxBytes - fixed) / scale) * 0.95;
  for (let attempt = 0; attempt < 6; attempt++) {
    let used = 0;
    const kept = new Set<object>();
    for (const item of items) {
      if (used + item.size > budget) break;
      used += item.size;
      kept.add(item.value);
    }
    const network = base.network.filter((entry) => kept.has(entry));
    const entries = base.entries.filter((entry) => kept.has(entry));
    const bundle = buildBundle({ ...base, network, entries, elements }, full);
    if (bundleBytes(bundle) <= maxBytes) {
      const logs = (list: BundleInput['entries']) => list.filter((entry) => entry.kind !== 'request').length;
      trimmed.network = base.network.length - network.length;
      trimmed.console = logs(base.entries) - logs(entries);
      trimmed.elements = (base.elements?.length ?? 0) - (elements?.length ?? 0);
      return { ...bundle, trimmed };
    }
    budget *= 0.7;
  }
  const bundle = buildBundle({ ...empty, elements }, full);
  return { ...bundle, trimmed: { ...trimmed, network: base.network.length, console: base.entries.filter((entry) => entry.kind !== 'request').length, elements: (base.elements?.length ?? 0) - (elements?.length ?? 0) } };
}

type BodyField = 'requestBody' | 'responseBody';

/**
 * Drops bodies from the largest until the bundle fits; small bodies stay.
 * Returns undefined when a few rounds are not enough; then all bodies are dropped.
 */
function dropLargestBodies(input: BundleInput, full: Summaries, size: number, maxBytes: number): { bundle: CaptureBundle; dropped: number } | undefined {
  const { policy } = input;
  const bodies: { list: 'network' | 'entries'; index: number; field: BodyField; size: number }[] = [];
  // Size is the body length after redaction; markers and truncated bodies take almost nothing.
  const add = (list: 'network' | 'entries', index: number, field: BodyField, body: string | undefined, truncated?: boolean, mime?: string) => {
    const size = redactBody(body, policy, truncated, mime).text?.length ?? 0;
    if (size > 100) bodies.push({ list, index, field, size });
  };
  const pages = input.entries.filter((entry): entry is PageRequestEntry => entry.kind === 'request');
  const pairs = pairPageRequests(input.network, pages);
  input.network.forEach((entry, index) => {
    // The page entry body wins in the HAR, so the network body is unused.
    if (pairs.get(entry)?.requestBody !== undefined) return;
    add('network', index, 'requestBody', entry.requestBody, false, entry.requestHeaders?.find((header) => header.name.toLowerCase() === 'content-type')?.value);
  });
  input.entries.forEach((entry, index) => {
    if (entry.kind !== 'request') return;
    add('entries', index, 'requestBody', entry.requestBody);
    add('entries', index, 'responseBody', entry.responseBody, entry.truncated, entry.responseType);
  });
  bodies.sort((a, b) => b.size - a.size);

  let dropped = 0;
  for (let attempt = 0; attempt < 8 && dropped < bodies.length; attempt++) {
    // Bodies appear at most once in the bundle; the estimate uses their raw length with a margin.
    let need = (size - maxBytes) * 1.05;
    while (need > 0 && dropped < bodies.length) need -= bodies[dropped++].size;
    const network = input.network.slice();
    const entries = input.entries.slice();
    for (const body of bodies.slice(0, dropped)) {
      if (body.list === 'network') network[body.index] = { ...network[body.index], [body.field]: BODY_TOO_LARGE };
      else entries[body.index] = { ...(entries[body.index] as PageRequestEntry), [body.field]: BODY_TOO_LARGE, ...(body.field === 'responseBody' ? { truncated: false } : {}) };
    }
    const bundle = buildBundle({ ...input, network, entries }, full);
    size = bundleBytes(bundle);
    if (size <= maxBytes) return { bundle, dropped };
  }
  return undefined;
}
