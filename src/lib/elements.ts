import { selectorFor, type SelectorNode } from './selector.ts';
import type { ElementInfo, PageGeometry } from './types.ts';

const MAX_ELEMENTS = 1_500;
// Cap on visited nodes, so a huge DOM does not slow capture down.
const MAX_VISITED = 50_000;
const MIN_SIZE = 4;
// Cap on elementsFromPoint calls per capture, so occlusion checks stay well under the reply timeout.
const MAX_HIT_TESTS = 4_000;
// Probe at most this many layers under a point.
const MAX_STACK = 8;
// Wrapped elements with more visible line fragments are kept without probing.
const MAX_FRAGMENTS = 4;
const TEXT_LIMIT = 120;
const INTERESTING = new Set([
  'a', 'button', 'input', 'ul', 'ol', 'select', 'textarea', 'label', 'summary', 'img', 'svg', 'video', 'canvas',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'td', 'th', 'tr', 'table', 'form', 'nav', 'header',
  'footer', 'main', 'aside', 'section', 'article', 'dialog', 'span', 'div',
]);

/** Visible elements in the viewport, so the Mac editor can hit-test a click on the screenshot. */
export function collectElements(includeText: boolean): ElementInfo[] {
  const result: ElementInfo[] = [];
  const width = window.innerWidth;
  const height = window.innerHeight;
  const isUnique = uniqueInDocument;

  // Zakrytí jiným prvkem (otevřený modal): jen do rozpočtu dotazů, pak se už nefiltruje.
  let budget = MAX_HIT_TESTS;
  const opaqueCache = new Map<Element, boolean>();
  const stackAt = (x: number, y: number) => (budget-- > 0 ? document.elementsFromPoint(x, y) : null);
  const opaque = (layer: Element) => {
    let value = opaqueCache.get(layer);
    if (value === undefined) opaqueCache.set(layer, (value = paintsOpaque(layer)));
    return value;
  };
  const covered = (node: Element, rect: DOMRect) => budget > 0 && isCovered(node, fragmentPoints(node, rect, width, height), stackAt, opaque);

  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
  const depthOf = new Map<Element, number>();
  let visited = 0;
  for (let node = walker.currentNode as Element | null; node && visited++ < MAX_VISITED; node = walker.nextNode() as Element | null) {
    const depth = (node.parentElement ? depthOf.get(node.parentElement) ?? 0 : 0) + 1;
    depthOf.set(node, depth);
    if (result.length >= MAX_ELEMENTS) break;

    const tag = node.tagName.toLowerCase();
    if (!INTERESTING.has(tag) && !node.hasAttribute('role')) continue;
    const rect = node.getBoundingClientRect();
    if (!measurable(rect, width, height)) continue;
    if ((tag === 'div' || tag === 'span') && !isMeaningfulContainer(node)) continue;
    const style = getComputedStyle(node);
    if (hiddenStyle(style)) continue;
    // elementsFromPoint prvky s pointer-events: none vynechá, jejich zakrytí nejde poznat.
    if (style.pointerEvents !== 'none' && covered(node, rect)) continue;

    result.push({
      ...describeElement(node, includeText, isUnique),
      rect: { x: round(rect.x), y: round(rect.y), width: round(rect.width), height: round(rect.height) },
      depth,
    });
  }
  return result;
}

/** Selector check against the live document. */
export function uniqueInDocument(selector: string): boolean {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

/** An element the map may contain, judged by tag, role and attributes alone (no layout). */
export function isCandidate(node: Element): boolean {
  const tag = node.tagName.toLowerCase();
  if (!INTERESTING.has(tag) && !node.hasAttribute('role')) return false;
  return (tag !== 'div' && tag !== 'span') || isMeaningfulContainer(node);
}

/** Big enough and inside the viewport. */
export function measurable(rect: DOMRect, width: number, height: number): boolean {
  if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) return false;
  return !(rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height);
}

export function hiddenStyle(style: CSSStyleDeclaration): boolean {
  return style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0;
}

/** What the map says about an element besides its rect. */
export function describeElement(node: Element, includeText: boolean, isUnique: (selector: string) => boolean) {
  return {
    selector: selectorFor(node as unknown as SelectorNode, isUnique),
    tag: node.tagName.toLowerCase(),
    role: node.getAttribute('role') ?? undefined,
    name: accessibleName(node),
    text: includeText ? directText(node) : undefined,
  };
}

interface Box { left: number; top: number; right: number; bottom: number }

/** Center and four slightly inset corners of the visible part of an element, in viewport coordinates. */
export function probePoints(rect: Box, width: number, height: number): Array<[number, number]> {
  const left = Math.max(rect.left, 0);
  const top = Math.max(rect.top, 0);
  const right = Math.min(rect.right, width);
  const bottom = Math.min(rect.bottom, height);
  if (right <= left || bottom <= top) return [];
  const dx = Math.min(2, (right - left) / 4);
  const dy = Math.min(2, (bottom - top) / 4);
  return [
    [(left + right) / 2, (top + bottom) / 2],
    [left + dx, top + dy],
    [right - dx, top + dy],
    [left + dx, bottom - dy],
    [right - dx, bottom - dy],
  ];
}

/**
 * An element under another layer (an open modal) is not in the screenshot.
 * At each probe point the layers above the element are checked from the top: the element counts as covered there only
 * when an opaque layer comes before the element or its ancestors. Translucent scrims and transparent click catchers
 * do not hide it. Without a stack (budget spent) or a decision within MAX_STACK layers the element stays.
 */
export function isCovered(node: Node, points: Array<[number, number]>, stackAt: (x: number, y: number) => Element[] | null,
  opaque: (layer: Element) => boolean): boolean {
  if (points.length === 0) return false;
  return points.every(([x, y]) => {
    const stack = stackAt(x, y);
    if (!stack) return false;
    for (const layer of stack.slice(0, MAX_STACK)) {
      if (node.contains(layer) || layer.contains(node)) return false;
      if (opaque(layer)) return true;
    }
    return false;
  });
}

/** Probe points of the visible line fragments of an element; too many fragments return none, so the element stays. */
function fragmentPoints(node: Element, rect: Box, width: number, height: number): Array<[number, number]> {
  const fragments = [...node.getClientRects()].filter((item) => item.width > 0 && item.height > 0
    && item.right > 0 && item.bottom > 0 && item.left < width && item.top < height);
  if (fragments.length <= 1) return probePoints(rect, width, height);
  return fragments.length > MAX_FRAGMENTS ? [] : fragments.flatMap((item) => probePoints(item, width, height));
}

/** A layer that paints an opaque box: fully opaque background or a replaced element, without its own transparency. */
function paintsOpaque(layer: Element): boolean {
  const style = getComputedStyle(layer);
  if (style.visibility !== 'visible' || Number(style.opacity) < 1) return false;
  return ['img', 'video', 'canvas', 'iframe'].includes(layer.tagName.toLowerCase()) || isOpaqueColor(style.backgroundColor);
}

/** Computed color with full alpha (`rgb(…)`, `rgba(…, 1)`, `rgb(… / 100%)`). */
export function isOpaqueColor(color: string): boolean {
  const parts = /^rgba?\(([^)]*)\)$/.exec(color.trim())?.[1].split(/[\s,/]+/).filter(Boolean);
  if (!parts || parts.length < 3) return false;
  if (parts.length === 3) return true;
  const alpha = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
  return alpha >= 1;
}

/** Plain wrapper divs add noise, keep only ones with own text, handlers or semantics. */
function isMeaningfulContainer(node: Element): boolean {
  if (node.hasAttribute('onclick') || node.hasAttribute('tabindex') || node.hasAttribute('aria-label')) return true;
  if ([...node.attributes].some((attribute) => attribute.name.startsWith('data-test') || attribute.name === 'data-qa' || attribute.name === 'data-cy')) return true;
  return Boolean(directText(node));
}

function accessibleName(node: Element): string | undefined {
  const value =
    node.getAttribute('aria-label') ??
    node.getAttribute('title') ??
    node.getAttribute('alt') ??
    node.getAttribute('placeholder') ??
    (node instanceof HTMLInputElement && node.type !== 'password' && (node.type === 'submit' || node.type === 'button') ? node.value : null);
  return value ? value.slice(0, TEXT_LIMIT) : undefined;
}

function directText(node: Element): string | undefined {
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) return undefined;
  let text = '';
  for (const child of node.childNodes) if (child.nodeType === Node.TEXT_NODE) text += child.textContent ?? '';
  text = text.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, TEXT_LIMIT) : undefined;
}

export function pageGeometry(): PageGeometry {
  const viewport = window.visualViewport;
  return {
    screenX: window.screenX,
    screenY: window.screenY,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    visualViewport: viewport
      ? { offsetLeft: viewport.offsetLeft, offsetTop: viewport.offsetTop, scale: viewport.scale, width: viewport.width, height: viewport.height }
      : undefined,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
