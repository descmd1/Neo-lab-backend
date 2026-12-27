import { describe, expect, it } from 'vitest';
import {
  isOperatorTemporaryPassword,
  newOperatorTemporaryPassword,
} from './operator-temporary-password.js';

describe('operator temporary passwords', () => {
  it('recognises everything it issues', () => {
    for (let i = 0; i < 200; i += 1)
      expect(isOperatorTemporaryPassword(newOperatorTemporaryPassword())).toBe(true);
  });

  const issued = 'Tmp-abcDEF012_ghi-JKL345';
  it.each([
    ['spaces around it', `  ${issued} `],
    ['a tab and a new line', `\t${issued}\n`],
    ['a non-breaking space', `${issued}\u00a0`],
    ['a zero-width space', issued.replace('abc', 'a\u200bbc')],
    ['a Cyrillic letter', issued.replace('p', '\u0440')],
    ['a non-breaking hyphen', issued.replace('-', '\u2011')],
  ])('recognises one with %s', (_name, variant) => {
    expect(isOperatorTemporaryPassword(variant)).toBe(true);
  });

  it.each([
    'a-perfectly-fine-passphrase',
    'Tmp-short-phrase',
    `${issued}x`,
    `my ${issued}`,
    issued.toLowerCase(),
    'Tmp-four words with spaces',
  ])('leaves %j alone', (chosen) => {
    expect(isOperatorTemporaryPassword(chosen)).toBe(false);
  });
});
