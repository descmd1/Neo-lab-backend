import { randomBytes } from 'node:crypto';
import { lookalikeForm } from './password-lookalike.js';

/**
 * An operator's temporary password is only ever made here, by the command line, so a new password of
 * this form is refused outright. That keeps every temporary password an operator was ever given
 * refused, without storing anything about it, including for accounts that replaced theirs long ago.
 */
export const newOperatorTemporaryPassword = (): string =>
  `Tmp-${randomBytes(15).toString('base64url')}`;

const ISSUED = /^Tmp-[A-Za-z0-9_-]{20}$/;

/** Also true for a spelling that only adds outer spaces, invisible or look-alike characters. */
export const isOperatorTemporaryPassword = (password: string): boolean =>
  ISSUED.test(lookalikeForm(password));
