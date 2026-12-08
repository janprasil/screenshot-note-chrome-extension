import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCovered, isOpaqueColor, probePoints } from '../src/lib/elements.ts';

// Minimal DOM stand-in: contains() over a parent chain.
class FakeNode {
  readonly parent: FakeNode | null;
  constructor(parent: FakeNode | null = null) {
    this.parent = parent;
  }
  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parent) if (node === this) return true;
    return false;
  }
}

test('probe points: center and inset corners, clipped to the viewport', () => {
  assert.deepEqual(probePoints({ left: 10, top: 20, right: 110, bottom: 60 }, 1000, 800), [
    [60, 40], [12, 22], [108, 22], [12, 58], [108, 58],
  ]);
  assert.deepEqual(probePoints({ left: -50, top: 0, right: 50, bottom: 40 }, 1000, 800)[0], [25, 20]);
  assert.deepEqual(probePoints({ left: 1200, top: 0, right: 1300, bottom: 40 }, 1000, 800), []);
});

test('an element under an opaque modal is covered, under a scrim or catcher it is not', () => {
  const page = new FakeNode();
  const button = new FakeNode(page);
  const icon = new FakeNode(button);
  const modal = new FakeNode(page);
  const modalText = new FakeNode(modal);
  const scrim = new FakeNode(page);
  const catcher = new FakeNode(page);
  const opaque = (layer: Element) => (layer as unknown as FakeNode) === modal;
  const points = probePoints({ left: 0, top: 0, right: 40, bottom: 20 }, 1000, 800);
  const stack = (...layers: FakeNode[]) => () => layers as unknown as Element[];
  const node = button as unknown as Node;
  // Text inside the modal is on top, the modal box below it hides the button.
  assert.equal(isCovered(node, points, stack(modalText, modal, button, page), opaque), true);
  // A transparent catcher above the modal does not stop the check.
  assert.equal(isCovered(node, points, stack(catcher, modal, button, page), opaque), true);
  // A translucent scrim alone keeps the button visible.
  assert.equal(isCovered(node, points, stack(scrim, button, page), opaque), false);
  // The button's own child on top means it is visible.
  assert.equal(isCovered(node, points, stack(icon, button, page), opaque), false);
  // One visible point is enough.
  let calls = 0;
  const partly = () => (calls++ === 2 ? [icon, button, page] : [modal, button, page]) as unknown as Element[];
  assert.equal(isCovered(node, points, partly, opaque), false);
  // No stack (budget spent) keeps the element.
  assert.equal(isCovered(node, points, () => null, opaque), false);
});

test('only fully opaque colors hide what is below', () => {
  for (const color of ['rgb(255, 0, 0)', 'rgba(0, 0, 0, 1)', 'rgb(0 0 0 / 100%)']) assert.equal(isOpaqueColor(color), true, color);
  for (const color of ['transparent', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0.4)', 'rgb(0 0 0 / 50%)']) assert.equal(isOpaqueColor(color), false, color);
});
