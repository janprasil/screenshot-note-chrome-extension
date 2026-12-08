import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCovered, isTransparent, probePoints } from '../src/lib/elements.ts';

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

test('an element under a modal backdrop is covered, its own children are not', () => {
  const page = new FakeNode();
  const button = new FakeNode(page);
  const icon = new FakeNode(button);
  const backdrop = new FakeNode(page);
  const points = probePoints({ left: 0, top: 0, right: 40, bottom: 20 }, 1000, 800);
  const hit = (target: FakeNode) => () => target as unknown as Element;
  assert.equal(isCovered(button as unknown as Node, points, hit(backdrop)), true);
  assert.equal(isCovered(button as unknown as Node, points, hit(icon)), false);
  // One visible corner is enough.
  let calls = 0;
  const partly = () => (calls++ === 2 ? icon : backdrop) as unknown as Element;
  assert.equal(isCovered(button as unknown as Node, points, partly), false);
  // Nothing at the point (outside the document) does not count as covered.
  assert.equal(isCovered(button as unknown as Node, points, () => null), false);
});

test('a layer that paints nothing does not cover the element', () => {
  const page = new FakeNode();
  const button = new FakeNode(page);
  const catcher = new FakeNode(page);
  const points = probePoints({ left: 0, top: 0, right: 40, bottom: 20 }, 1000, 800);
  const hit = () => catcher as unknown as Element;
  assert.equal(isCovered(button as unknown as Node, points, hit, () => false), false);
  assert.equal(isCovered(button as unknown as Node, points, hit, () => true), true);
});

test('only zero alpha counts as a transparent background', () => {
  for (const color of ['transparent', 'rgba(0, 0, 0, 0)', 'rgb(0 0 0 / 0)', 'rgb(0 0 0 / 0%)']) assert.equal(isTransparent(color), true, color);
  for (const color of ['rgb(255, 0, 0)', 'rgb(0, 0, 0)', 'rgba(0, 0, 0, 0.5)', 'rgb(0 0 0 / 50%)']) assert.equal(isTransparent(color), false, color);
});
