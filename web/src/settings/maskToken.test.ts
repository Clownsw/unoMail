import { describe, expect, it } from 'vitest';
import { DEFAULT_TOKEN_LENGTH, MAX_TOKEN_LENGTH, MIN_TOKEN_LENGTH, generateMaskToken, isValidMaskLocalPart } from './maskToken';

describe('generateMaskToken', () => {
  it('makes unbiased base32 tokens of the requested length', () => {
    for (const length of [MIN_TOKEN_LENGTH, DEFAULT_TOKEN_LENGTH, MAX_TOKEN_LENGTH]) {
      const token = generateMaskToken(length);
      expect(token).toMatch(/^[a-z2-7]+$/);
      expect(token).toHaveLength(length);
    }
  });

  it('does not repeat itself', () => {
    const seen = new Set(Array.from({ length: 20 }, () => generateMaskToken(MIN_TOKEN_LENGTH)));
    expect(seen.size).toBe(20);
  });

  it('rejects lengths outside the slider range', () => {
    for (const length of [MIN_TOKEN_LENGTH - 1, MAX_TOKEN_LENGTH + 1, 0, 26.5, Number.NaN]) {
      expect(() => generateMaskToken(length)).toThrow();
    }
  });
});

describe('isValidMaskLocalPart', () => {
  it('accepts letters, digits, dots and hyphens, and keeps case', () => {
    for (const local of ['shop', 'shop.tag', 'shop-tag', 'shop_tag', 'John.Doe', 'JOHN.DOE']) {
      expect(isValidMaskLocalPart(local), local).toBe(true);
    }
  });

  it('rejects the subaddress separator, bad dots, empty and overlong input', () => {
    for (const local of ['shop+tag', '.shop', 'shop.', 'sh..op', '', 'a'.repeat(65)]) {
      expect(isValidMaskLocalPart(local), local).toBe(false);
    }
  });
});
