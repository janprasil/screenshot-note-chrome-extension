import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY } from '../src/lib/defaults.ts';
import { REDACTED, redactBody, redactHeaders, redactUrl } from '../src/lib/redact.ts';

test('header names are matched by sensitive pattern, not only the exact list', () => {
  const names = ['Cf-Access-Jwt-Assertion', 'DPoP', 'X-Ms-Client-Principal', 'PRIVATE-TOKEN', 'X-Amz-Security-Token', 'Ocp-Apim-Subscription-Key', 'api-key', 'X-CSRFToken', 'X-Session-Id', 'X-Signature', 'X-Goog-Credential', 'X-Password'];
  const redacted = redactHeaders(names.map((name) => ({ name, value: 'SECRET' })), DEFAULT_POLICY);
  for (const header of redacted) assert.equal(header.value, REDACTED, header.name);

  const kept = redactHeaders(
    [
      { name: 'Accept', value: 'application/json' },
      { name: 'Keep-Alive', value: 'timeout=5' },
      { name: 'Access-Control-Allow-Credentials', value: 'true' },
      { name: 'WWW-Authenticate', value: 'Bearer error="invalid_token"' },
    ],
    DEFAULT_POLICY,
  );
  assert.deepEqual(kept.map((header) => header.value), ['application/json', 'timeout=5', 'true', 'Bearer error="invalid_token"']);

  const [scheme, location] = redactHeaders(
    [{ name: 'X-Session', value: 'Bearer abc' }, { name: 'Location', value: '/f?X-Amz-Signature=SECRET' }],
    DEFAULT_POLICY,
  );
  assert.equal(scheme.value, `Bearer ${REDACTED}`);
  assert.doesNotMatch(location.value, /SECRET/);
});

test('query parameter names are matched by sensitive pattern', () => {
  const url = redactUrl(
    'https://bucket.storage.example/f?X-Amz-Algorithm=HMAC&X-Amz-Credential=S1&X-Amz-Security-Token=S2&X-Amz-Signature=S3&auth=S4&sessionid=S5&client_secret=S6&jwt=S7&page=2',
    DEFAULT_POLICY,
  );
  assert.doesNotMatch(url, /S\d/);
  assert.match(url, /X-Amz-Algorithm=HMAC/);
  assert.match(url, /page=2/);
  assert.doesNotMatch(redactUrl('https://a.example/#/cb?refreshToken=S1', DEFAULT_POLICY), /S1/);
  assert.doesNotMatch(redactUrl('https://a.example/?%74oken=S1&PHPSESSID=S2&pwd=S3&ticket=S4', DEFAULT_POLICY), /S\d/);
});

test('body and console redaction share the key pattern and hide JWTs and card numbers by value', async () => {
  const { redactBody, redactSecretsInText } = await import('../src/lib/redact.ts');
  const policy = { ...DEFAULT_POLICY, includeBodies: true };
  const form = redactBody('credential=eyJhbGciOiJSUzI1NiJ9.UEFZTE9BRA.c2ln&SAMLResponse=PHNhbWxwOlJlc3BvbnNlPg%3D%3D&shipping=fast', policy).text!;
  assert.doesNotMatch(form, /eyJhbGci|PHNhbWxw/);
  assert.match(form, /shipping=fast/);
  const json = JSON.parse(redactBody(JSON.stringify({ jwt: 'x', assertion: 'x', code_verifier: 'x', cvc: '123', cc_number: '4111', pan: '4111', pin: '1234', iban: 'CZ65', cookie: 'sid=1', ssn: '1', company: 'ACME', note: '4111 1111 1111 1111', id: 'eyJhbGciOiJIUzI1NiJ9.e30.sig' }), policy).text!);
  for (const key of ['jwt', 'assertion', 'code_verifier', 'cvc', 'cc_number', 'pan', 'pin', 'iban', 'cookie', 'ssn', 'note', 'id']) assert.equal(json[key], REDACTED, key);
  assert.equal(json.company, 'ACME');
  const text = redactSecretsInText('{"credential":"eyJ.a.b","cookie":"sid=1","order":"1234567890123"} token eyJhbGciOiJIUzI1NiJ9.e30.c2ln card 4111-1111-1111-1111', DEFAULT_POLICY);
  assert.doesNotMatch(text, /sid=1|eyJhbGci|4111-1111/);
  assert.match(text, /1234567890123/);
});

test('token-like path segments, capability URLs and URLs in other headers are redacted', () => {
  assert.equal(redactUrl('https://hooks.slack.com/services/T000/B000/XXXXSECRET', DEFAULT_POLICY), `https://hooks.slack.com/services/${REDACTED}`);
  assert.equal(redactUrl('https://discord.com/api/webhooks/123/abcDEF', DEFAULT_POLICY), `https://discord.com/api/webhooks/123/${REDACTED}`);
  assert.equal(redactUrl('https://app.test/reset/Qx7kP2mZ9vL4tR8wN3bY6c', DEFAULT_POLICY), `https://app.test/reset/${REDACTED}`);
  const kept = 'https://app.test/blog/release-notes-for-version-2024/8d3f0c1e-1b2a-4c3d-9e8f-0a1b2c3d4e5f';
  assert.equal(redactUrl(kept, DEFAULT_POLICY), kept);
  const [link] = redactHeaders([{ name: 'Link', value: '<https://cdn.test/x?token=abc>; rel=preload' }], DEFAULT_POLICY);
  assert.doesNotMatch(link.value, /abc/);
});

test('timestamps, class names and file names are not mistaken for secrets', async () => {
  const { redactBody, redactSecretsInText } = await import('../src/lib/redact.ts');
  const policy = { ...DEFAULT_POLICY, includeBodies: true };
  const json = JSON.parse(redactBody(JSON.stringify({ createdAt: 1733846400000, at: '1733846400123', className: 'btn', businessName: 'ACME', accountId: 'acc_1', ssn: '1', cc_number: '4', cc: 'a@b' }), policy).text!);
  assert.equal(json.createdAt, 1733846400000);
  assert.equal(json.at, '1733846400123');
  assert.equal(json.className, 'btn');
  assert.equal(json.businessName, 'ACME');
  assert.equal(json.ssn, REDACTED);
  assert.equal(json.cc_number, REDACTED);
  assert.match(redactSecretsInText('took 1733846400123 ms', DEFAULT_POLICY), /1733846400123/);
  for (const url of ['https://cdn.test/assets/main.a1b2c3d4e5f6a7b8c9.js', 'https://app.test/img/IMG_20241210_123456789.jpg', 'https://app.test/blog/release_notes_2024_final_v2']) {
    assert.equal(redactUrl(url, DEFAULT_POLICY), url);
  }
});

test('path secrets with separators, percent-encoding or JWT shape are still hidden', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  for (const url of [`https://app.test/reset/${jwt}`, 'https://app.test/k/sk_live_51H8xYzAbCdEfGh2IjKlMn', 'https://app.test/t/Ab3_dE9x_Qz7Lm2Np4Rs8Tv', 'https://app.test/t/aB3dE9xQz7Lm2Np4Rs8T%2BWx%3D']) {
    assert.equal(redactUrl(url, DEFAULT_POLICY).includes(REDACTED), true, url);
  }
  const json = JSON.parse(redactBody(JSON.stringify({ userSSN: '1', customerSsn: '2' }), { ...DEFAULT_POLICY, includeBodies: true }).text!);
  assert.equal(json.userSSN, REDACTED);
  assert.equal(json.customerSsn, REDACTED);
});

test('ordinary slugs with numbers and codes stay readable', () => {
  for (const slug of ['product-SKU12345-blue', 'iphone-15-pro-max-256gb', 'windows-11-24h2-update-guide', 'covid19-vaccine-update', 'top-10-tips-for-html5-beginners', 'order-ABC123-confirmation', 'my-blog-post-about-OAuth2', 'the-iPhone-16-review-2024']) {
    const url = `https://app.test/blog/${slug}`;
    assert.equal(redactUrl(url, DEFAULT_POLICY), url);
  }
});
