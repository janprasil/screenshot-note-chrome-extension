import { selectorFor, type SelectorNode } from './selector.ts';
import type { ElementInfo, PageGeometry } from './types.ts';

const MAX_ELEMENTS = 1_500;
// Cap on visited nodes, so a huge DOM does not slow capture down.
const MAX_VISITED = 50_000;
const MIN_SIZE = 4;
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
  const isUnique = (selector: string) => {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };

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
    if (rect.width < MIN_SIZE || rect.height < MIN_SIZE) continue;
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= width || rect.top >= height) continue;
    if ((tag === 'div' || tag === 'span') && !isMeaningfulContainer(node)) continue;
    const style = getComputedStyle(node);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    if (isCovered(node, probePoints(rect, width, height), (x, y) => document.elementFromPoint(x, y))) continue;

    result.push({
      selector: selectorFor(node as unknown as SelectorNode, isUnique),
      tag,
      role: node.getAttribute('role') ?? undefined,
      name: accessibleName(node),
      text: includeText ? directText(node) : undefined,
      rect: { x: round(rect.x), y: round(rect.y), width: round(rect.width), height: round(rect.height) },
      depth,
    });
  }
  return result;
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
 * An element under another layer (an open modal, an overlay) is not in the screenshot.
 * It is covered when the topmost element at every probe point lies outside it.
 */
export function isCovered(node: Node, points: Array<[number, number]>, hitTest: (x: number, y: number) => Element | null): boolean {
  if (points.length === 0) return false;
  return points.every(([x, y]) => {
    const hit = hitTest(x, y);
    return hit !== null && !node.contains(hit);
  });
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
