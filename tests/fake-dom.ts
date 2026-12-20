// Minimal DOM, observers and animation frames for the content script side of the element track (lib/track-page.ts).
// Observers do nothing on their own: a test calls `fire` to report what the browser would.
type Rect = { x: number; y: number; width: number; height: number };

export class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly id: string;
  readonly attributes: Array<{ name: string; value: string }> = [];
  readonly children: FakeElement[] = [];
  readonly childNodes: Array<{ nodeType: number; textContent: string }> = [];
  parentElement: FakeElement | null = null;
  isConnected = true;
  rect: Rect;

  constructor(tag: string, id = '', rect: Rect = { x: 0, y: 0, width: 100, height: 20 }, text = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.rect = rect;
    if (text) this.childNodes.push({ nodeType: 3, textContent: text });
  }

  append(...children: FakeElement[]): this {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
    return this;
  }

  getAttribute(name: string): string | null {
    return this.attributes.find((attribute) => attribute.name === name)?.value ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  getBoundingClientRect() {
    const { x, y, width, height } = this.rect;
    const scroll = globalThis.window as unknown as { scrollX: number; scrollY: number };
    // Rects are kept in document coordinates; the viewport rect depends on the scroll.
    const left = x - scroll.scrollX;
    const top = y - scroll.scrollY;
    return { x: left, y: top, width, height, left, top, right: left + width, bottom: top + height };
  }
}

export class FakeObserver {
  static all: FakeObserver[] = [];
  readonly kind: string;
  readonly callback: (entries: unknown[]) => void;
  readonly observed = new Set<unknown>();
  disconnected = false;
  constructor(kind: string, callback: (entries: unknown[]) => void) {
    this.kind = kind;
    this.callback = callback;
    FakeObserver.all.push(this);
  }
  observe(target: unknown): void {
    this.observed.add(target);
  }
  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }
  fire(entries: unknown[]): void {
    if (!this.disconnected) this.callback(entries);
  }
  static of(kind: string): FakeObserver {
    return FakeObserver.all.filter((observer) => observer.kind === kind).at(-1)!;
  }
}

/** Installs a page whose body holds `elements`; returns the window, the document and helpers. */
export function installFakeDom(elements: FakeElement[]) {
  FakeObserver.all = [];
  const html = new FakeElement('html', '', { x: 0, y: 0, width: 1000, height: 5000 });
  const body = new FakeElement('body', '', { x: 0, y: 0, width: 1000, height: 5000 });
  html.append(body.append(...elements));
  const document = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    documentElement: html,
    body,
    querySelectorAll: () => [html],
    createTreeWalker(root: FakeElement) {
      const nodes: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        nodes.push(node);
        node.children.forEach(walk);
      };
      walk(root);
      let index = 0;
      return { currentNode: nodes[0], nextNode: () => nodes[++index] ?? null };
    },
  });
  const window = Object.assign(new EventTarget(), {
    screenX: 0, screenY: 0, outerWidth: 1000, outerHeight: 800, innerWidth: 1000, innerHeight: 700, devicePixelRatio: 2,
    scrollX: 0, scrollY: 0,
  }) as any;
  window.top = window;
  let frames = 0;
  Object.assign(globalThis, {
    document, window,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_ELEMENT: 1 },
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    IntersectionObserver: class extends FakeObserver { constructor(callback: (entries: unknown[]) => void) { super('intersection', callback); } },
    ResizeObserver: class extends FakeObserver { constructor(callback: (entries: unknown[]) => void) { super('resize', callback); } },
    MutationObserver: class extends FakeObserver { constructor(callback: (entries: unknown[]) => void) { super('mutation', callback); } },
    // An animation frame comes 16 ms later, like a 60 Hz display; a hidden page gets none until it is visible again.
    requestAnimationFrame: (callback: () => void) => {
      frames++;
      const run = () => (document.visibilityState === 'hidden' ? setTimeout(run, 16) : callback());
      return setTimeout(run, 16);
    },
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  /** Reports elements entering the viewport, as IntersectionObserver would. */
  const intersect = (...targets: FakeElement[]) => FakeObserver.of('intersection').fire(targets.map((target) => ({ target, isIntersecting: true })));
  const setVisibility = (state: 'visible' | 'hidden') => {
    document.visibilityState = state;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  return { window, document, intersect, setVisibility, animationFrames: () => frames };
}
