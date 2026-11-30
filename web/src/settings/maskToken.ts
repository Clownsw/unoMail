// Random local parts for masked addresses, generated in the browser so the preview equals
// the address that is created. The server revalidates charset, length and reservation.

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Smallest token worth generating: 16 base32 characters = 80 bits of entropy. */
export const MIN_TOKEN_LENGTH = 16;
/** Longest possible local part of a masked address (the server rejects anything over 64). */
export const MAX_TOKEN_LENGTH = 64;
/** Same length as the server's own generation, for clients that do not pick one. */
export const DEFAULT_TOKEN_LENGTH = 26;

/** Characters a user-chosen local part may contain. Case is part of the address. */
export const LOCAL_PART = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * A valid user-chosen local part: dot-atom, so no leading, trailing or doubled dot.
 * The server applies the same rule; this only gives feedback before submitting.
 */
export function isValidMaskLocalPart(local: string): boolean {
  return LOCAL_PART.test(local) && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..');
}

/**
 * An unbiased base32 token of exactly `length` characters, from `crypto.getRandomValues`.
 * Each character carries 5 bits: `length * 5` bits total, taken MSB-first from the bytes.
 */
export function generateMaskToken(length: number): string {
  if (!Number.isInteger(length) || length < MIN_TOKEN_LENGTH || length > MAX_TOKEN_LENGTH) throw new Error('token length out of range');
  const bytes = new Uint8Array(Math.ceil((length * 5) / 8));
  crypto.getRandomValues(bytes);
  let token = '';
  for (let group = 0; group < length; group++) {
    let value = 0;
    for (let bit = 0; bit < 5; bit++) {
      const n = group * 5 + bit;
      value = (value << 1) | ((bytes[n / 8 | 0] >> (7 - (n % 8))) & 1);
    }
    token += ALPHABET[value];
  }
  return token;
}
