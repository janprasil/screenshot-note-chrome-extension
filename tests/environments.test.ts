import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ENVIRONMENTS } from '../scripts/environments.mjs';

const manifest = JSON.parse(readFileSync(new URL('../src/manifest.json', import.meta.url), 'utf8'));

// Chrome derives the extension ID from the SHA-256 of the public key, hex digits mapped to a-p.
function extensionId(key: string): string {
  const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join('');
}

test('each environment ID matches its key, so the Mac app allows the right extension', () => {
  for (const [name, env] of Object.entries(ENVIRONMENTS)) {
    assert.equal(extensionId(env.key ?? manifest.key), env.id, name);
  }
});

test('environments do not share an output folder, native host or ID', () => {
  const envs = Object.values(ENVIRONMENTS);
  for (const field of ['out', 'host', 'id'] as const) {
    assert.equal(new Set(envs.map((env) => env[field])).size, envs.length, field);
  }
  assert.equal(ENVIRONMENTS.production.out, 'dist');
  assert.equal(ENVIRONMENTS.production.key, null);
  assert.equal(ENVIRONMENTS.production.suffix, '');
});
