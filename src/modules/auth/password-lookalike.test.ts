import { describe, expect, it } from 'vitest';
import { lookalikeForm } from './password-lookalike.js';

const base = 'temporary-phrase-2468';
const fullWidth = Array.from(base)
  .map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0))
  .join('');

describe('lookalikeForm', () => {
  it.each([
    ['the same text', base],
    ['full-width characters', fullWidth],
    ['a Cyrillic letter', base.replace('e', '\u0435')],
    ['a Greek letter', base.replace('o', '\u03bf')],
    ['outer white space that trim() leaves', `\u0085${base}\u0085`],
    ['a zero-width space', base.replace('-', '\u200b-')],
    ['a non-breaking hyphen', base.replace('-', '\u2011')],
  ])('sees through %s', (_name, variant) => {
    expect(lookalikeForm(variant)).toBe(base);
  });

  it('keeps genuinely different passwords different', () => {
    for (const other of ['temporary-phrase-2469', 'Temporary-phrase-2468', 'temporary phrase 2468'])
      expect(lookalikeForm(other)).not.toBe(base);
  });
});
