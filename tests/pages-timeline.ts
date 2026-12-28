// Plays docs/fixtures/pages-timeline.json (ADR 0013) into a page recording, as the worker does from browser events.
import { readFileSync } from 'node:fs';
import { buildFittingBundle } from '../src/lib/capture.ts';
import { normalizePolicy } from '../src/lib/defaults.ts';
import { PageRecording } from '../src/lib/pages.ts';

export const timeline = JSON.parse(readFileSync(new URL('../docs/fixtures/pages-timeline.json', import.meta.url), 'utf8'));
const sources = { console: true, network: true, bodies: false };

export function timelineBundle() {
  const { startedAt, durationMs } = timeline.request.recording;
  const bounds = timeline.start.target.windowBounds;
  const recording = new PageRecording(timeline.start.id, 1, {
    screenX: bounds.x, screenY: bounds.y, outerWidth: bounds.width, outerHeight: bounds.height, innerWidth: 0, innerHeight: 0, devicePixelRatio: 0, scrollX: 0, scrollY: 0,
  }, sources);
  const addresses = new Map<string, string>();
  for (const { t, type, tab, document, url, title, ...event } of timeline.events) {
    const time = startedAt + t;
    if (url && document && type !== 'request') addresses.set(document, url);
    const page = { time, url: addresses.get(document) ?? '' };
    if (type === 'active') recording.show(time, tab);
    if ((type === 'active' && document) || type === 'document') recording.open(tab, document, time, url, title);
    if (type === 'address') recording.address(document, time, url, title);
    if (type === 'console') recording.log(tab, document, { kind: 'console', level: event.level, args: event.args, ...page }, tab === recording.tabId);
    if (type === 'error') recording.log(tab, document, { kind: 'error', message: event.message, unhandledRejection: false, ...page }, tab === recording.tabId);
    if (type === 'request') {
      recording.request({ requestId: event.id, tabId: tab, url, method: event.method, type: event.resourceType, startTime: time, endTime: time + event.durationMs, statusCode: event.status, time }, document);
    }
  }
  const { pages, dropped, entries, network } = recording.finish(startedAt, durationMs);
  const last = pages.at(-1)!;
  return JSON.parse(JSON.stringify(buildFittingBundle({
    page: { url: last.url, title: last.title, userAgent: 'fixture', language: 'cs', geometry: recording.geometry },
    entries, network, video: { recording: { startedAt, durationMs }, pages, dropped },
    policy: normalizePolicy(timeline.request.policy, sources), extensionVersion: '0.0.0-fixture', now: startedAt + 32_000,
  })));
}
