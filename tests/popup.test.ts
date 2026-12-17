import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('before consent the popup shows only the notice', () => {
  const html = readFileSync('src/popup/popup.html', 'utf8');
  const main = html.match(/<div id="main"[^>]*>/);
  assert.ok(main && /\shidden[\s>]/.test(main[0]), 'status and settings start hidden');
  const start = main.index!;
  // The wrapper closes right before the script tag.
  const end = html.lastIndexOf('</div>', html.indexOf('<script'));
  assert.ok(html.indexOf('id="disclosure"') < start, 'the notice stays outside the hidden block');
  for (const id of ['status', 'appHint', 'download', 'mode', 'options', 'bufferMs', 'export', 'error']) {
    const at = html.indexOf(`id="${id}"`);
    assert.ok(at > start && at < end, `${id} is inside the hidden block`);
  }
});
