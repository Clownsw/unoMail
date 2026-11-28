import { describe, expect, it } from 'vitest';
import { DEFAULT_TOKEN_LENGTH, MAX_TOKEN_LENGTH, MIN_TOKEN_LENGTH, generateMaskToken } from './maskToken';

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
