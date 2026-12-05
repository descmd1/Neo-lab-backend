import { randomBytes } from 'node:crypto';
import { hashCode } from '../auth/codes.js';

/**
 * Registration codes: issued by an operator (never by the application) so that a new business may
 * register while registration is invite-only. Format `reg.<256-bit secret>`. There is no business
 * id in it because no business exists yet. Only the SHA-256 is stored.
 */
const REG_RE = /^reg\.([A-Za-z0-9_-]{43})$/;
const MAX_LENGTH = 60;

export interface GeneratedRegistrationCode {
  code: string;
  hash: string;
}

export function generateRegistrationCode(): GeneratedRegistrationCode {
  const code = `reg.${randomBytes(32).toString('base64url')}`;
  return { code, hash: hashCode(code) };
}

/** The hash of a well-formed registration code, or undefined for anything else. */
export function parseRegistrationCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_LENGTH || !REG_RE.test(raw)) return undefined;
  return hashCode(raw);
}
