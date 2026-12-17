import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const keys = (file: string) => [...readFileSync(file, 'utf8').matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1]);

test('every text of the welcome page exists in each locale', () => {
  const used = keys('src/welcome/welcome.html');
  assert.ok(used.includes('welcomeDisclosure') && used.includes('disclosureOk'), 'the page carries the notice and its button');
  for (const locale of ['cs', 'en']) {
    const messages = JSON.parse(readFileSync(`src/_locales/${locale}/messages.json`, 'utf8'));
    for (const key of used) assert.ok(messages[key]?.message, `${locale}: ${key}`);
  }
});
