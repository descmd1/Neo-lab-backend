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
    ['a control character', `${base}\u0001`],
    ['control characters inside', base.replace('-', '\u007f-\u009f')],
    ['an annotation mark', `\ufff9${base}`],
    ['braille blanks around it', `\u2800${base} \u2800\u0000`],
    ['a zero-width space', base.replace('-', '\u200b-')],
    ['a non-breaking hyphen', base.replace('-', '\u2011')],
  ])('sees through %s', (_name, variant) => {
    expect(lookalikeForm(variant)).toBe(base);
  });

  it.each([
    ['another digit', 'temporary-phrase-2469'],
    ['a capital', 'Temporary-phrase-2468'],
    ['inner spaces', 'temporary phrase 2468'],
    ['a tab inside', base.replace('-', '\t-')],
    ['a braille blank inside, which shows as a gap', base.replace('-', '\u2800-')],
    ['an accent, which shows', `${base}\u0301`],
    ['another braille letter', `${base}\u2801`],
  ])('keeps a password with %s different', (_name, other) => {
    expect(lookalikeForm(other)).not.toBe(base);
  });

  it('leaves other scripts and emoji as they are', () => {
    for (const chosen of ['пароль', 'كلمة المرور', '密码 très sûr 🔑', 'ọ̀rọ̀-ìpamọ́'])
      expect(lookalikeForm(`${chosen}-z`)).toContain('-z');
    expect(lookalikeForm('密码-🔑-\u2801\u2803')).toBe('密码-🔑-\u2801\u2803');
  });
});
