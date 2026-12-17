import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const keys = (file: string) => [...readFileSync(file, 'utf8').matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1]);

test('every text of the welcome page exists in each locale', () => {
  const used = keys('src/welcome/welcome.html');
  assert.ok(used.includes('disclosure') && used.includes('disclosureOk'), 'the page carries the notice and its button');
  for (const locale of ['cs', 'en']) {
    const messages = JSON.parse(readFileSync(`src/_locales/${locale}/messages.json`, 'utf8'));
    for (const key of used) assert.ok(messages[key]?.message, `${locale}: ${key}`);
  }
});

test('before consent the popup shows only the notice', () => {
  const html = readFileSync('src/popup/popup.html', 'utf8');
  const main = html.indexOf('<div id="main" hidden>');
  assert.ok(main > html.indexOf('id="disclosure"'), 'status and settings sit in a hidden block after the notice');
  for (const id of ['status', 'appHint', 'mode', 'options', 'bufferMs', 'export']) assert.ok(html.indexOf(`id="${id}"`) > main, `${id} is inside the hidden block`);
});
