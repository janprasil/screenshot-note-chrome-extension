// One pattern for sensitive key names in bodies, console text and page-side serialization.
const KEY_PARTS = /pass|pwd|secret|token|otp|auth|key|session|cookie|csrf|signature|credential|jwt|assertion|saml|verifier|cvv|cvc|csc|card|ccnum|iban|oidc|principal|dpop/i;
// Short names that are sensitive only as a whole word, e.g. "pin" but not "shipping".
const KEY_WORDS = /(?:^|[^a-z])(?:pan|pin|ssn|cc(?:[_-]?(?:num|number|no))?)(?:$|[^a-z])|[a-z](?:Pan|Pin|Ssn|SSN)(?:$|[^a-z])/;

export function isSensitiveKeyName(key: string): boolean {
  return KEY_PARTS.test(key) || KEY_WORDS.test(key) || KEY_WORDS.test(key.toLowerCase());
}

const JWT = /^eyJ[\w-]{2,4096}\.[\w-]{2,65536}\.[\w-]{0,1024}$/;
// Card numbers start with 2–6 (Mastercard, Amex, Visa, Discover, UnionPay…); timestamps and most IDs start with 1.
const CARD = /^[2-6](?:[ -]?\d){12,18}$/;

/** A JWT or a payment card number (Luhn), hidden whatever its key is. */
export function isSecretValue(value: string): boolean {
  const trimmed = value.trim();
  return JWT.test(trimmed) || (CARD.test(trimmed) && luhn(trimmed.replace(/\D/g, '')));
}

const JWT_IN_TEXT = /\beyJ[\w-]{2,4096}\.[\w-]{2,65536}\.[\w-]{0,1024}/g;
const CARD_IN_TEXT = /(?<![\w.])[2-6](?:[ -]?\d){12,18}(?![\w.])/g;

/** Replaces JWTs and payment card numbers anywhere in free text. */
export function redactSecretValues(text: string, replacement: string): string {
  return text.replace(JWT_IN_TEXT, replacement).replace(CARD_IN_TEXT, (match) => (luhn(match.replace(/\D/g, '')) ? replacement : match));
}

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = digits.charCodeAt(digits.length - 1 - index) - 48;
    if (index % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}
