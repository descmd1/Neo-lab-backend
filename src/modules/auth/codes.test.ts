import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateCode, hashCode, parseCode, type CodePrefix } from './codes.js';

const PREFIXES: CodePrefix[] = ['rt', 'inv', 'rst'];

describe('generateCode', () => {
  it.each(PREFIXES)('%s: has the documented shape and a 256-bit secret', (prefix) => {
    const biz = randomUUID();
    const { code, hash } = generateCode(prefix, biz);
    expect(code).toMatch(new RegExp(`^${prefix}\\.${biz}\\.[A-Za-z0-9_-]{43}$`));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashCode(code));
  });

  it('never repeats', () => {
    const biz = randomUUID();
    const seen = new Set(Array.from({ length: 500 }, () => generateCode('inv', biz).code));
    expect(seen.size).toBe(500);
  });

  it('the stored hash does not reveal the code', () => {
    const { code, hash } = generateCode('rt', randomUUID());
    expect(hash).not.toContain(code.split('.')[2]);
  });

  it('lower-cases the business id', () => {
    const biz = randomUUID();
    expect(generateCode('rt', biz.toUpperCase()).code.split('.')[1]).toBe(biz);
  });
});

describe('parseCode', () => {
  it.each(PREFIXES)('round-trips a %s code to its business id and hash', (prefix) => {
    const biz = randomUUID();
    const { code, hash } = generateCode(prefix, biz);
    expect(parseCode(prefix, code)).toEqual({ businessId: biz, hash });
  });

  it('a code of one kind is not accepted as another (an invite cannot be used as a refresh token)', () => {
    for (const made of PREFIXES) {
      const { code } = generateCode(made, randomUUID());
      for (const asked of PREFIXES) {
        expect(parseCode(asked, code) !== undefined, `${made} as ${asked}`).toBe(made === asked);
      }
    }
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['number', 12],
    ['object', { code: 'x' }],
    ['array', ['rt.x.y']],
    ['empty string', ''],
    ['no dots', 'rtabc'],
    ['unknown prefix', `xx.${randomUUID()}.${'A'.repeat(43)}`],
    ['upper-case prefix', `RT.${randomUUID()}.${'A'.repeat(43)}`],
    ['non-uuid business', `rt.not-a-uuid.${'A'.repeat(43)}`],
    ['short secret', `rt.${randomUUID()}.${'A'.repeat(42)}`],
    ['long secret', `rt.${randomUUID()}.${'A'.repeat(44)}`],
    ['illegal secret characters', `rt.${randomUUID()}.${'A'.repeat(42)}+`],
    ['padding', `rt.${randomUUID()}.${'A'.repeat(42)}=`],
    ['trailing newline', `rt.${randomUUID()}.${'A'.repeat(43)}\n`],
    ['leading space', ` rt.${randomUUID()}.${'A'.repeat(43)}`],
    ['extra segment', `rt.${randomUUID()}.${'A'.repeat(43)}.x`],
    ['oversized', `rt.${randomUUID()}.${'A'.repeat(500)}`],
    ['sql-ish', "rt.' OR 1=1 --.x"],
  ])('rejects %s', (_label, raw) => {
    expect(parseCode('rt', raw)).toBeUndefined();
  });

  it('two codes for the same business hash differently', () => {
    const biz = randomUUID();
    expect(generateCode('rt', biz).hash).not.toBe(generateCode('rt', biz).hash);
  });
});
