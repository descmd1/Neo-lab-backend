import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashCode } from '../auth/codes.js';
import { generateRegistrationCode, parseRegistrationCode } from './registration-code.js';

describe('registration codes', () => {
  it('have the documented shape and a 256-bit secret, and never repeat', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const { code, hash } = generateRegistrationCode();
      expect(code).toMatch(/^reg\.[A-Za-z0-9_-]{43}$/);
      expect(hash).toBe(hashCode(code));
      seen.add(code);
    }
    expect(seen.size).toBe(300);
  });

  it('parse back to the stored hash', () => {
    const { code, hash } = generateRegistrationCode();
    expect(parseRegistrationCode(code)).toBe(hash);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
    ['empty', ''],
    ['no prefix', 'A'.repeat(43)],
    ['staff invite prefix', `inv.${'A'.repeat(43)}`],
    ['refresh prefix', `rt.${'A'.repeat(43)}`],
    ['upper-case prefix', `REG.${'A'.repeat(43)}`],
    ['short secret', `reg.${'A'.repeat(42)}`],
    ['long secret', `reg.${'A'.repeat(44)}`],
    ['bad characters', `reg.${'A'.repeat(42)}+`],
    ['trailing newline', `reg.${'A'.repeat(43)}\n`],
    ['leading space', ` reg.${'A'.repeat(43)}`],
    ['oversized', `reg.${randomBytes(200).toString('base64url')}`],
  ])('reject %s', (_label, raw) => {
    expect(parseRegistrationCode(raw)).toBeUndefined();
  });
});
