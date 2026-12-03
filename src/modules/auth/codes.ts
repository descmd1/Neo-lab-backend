import { createHash, randomBytes } from 'node:crypto';

/**
 * One-time secrets: refresh tokens, staff invite codes and password-reset codes.
 *
 * Format: `<prefix>.<businessId>.<secret>` where the secret is 256 random bits. The business id is
 * not secret (it is also inside the access token); it lets the server open the right tenant
 * transaction before it can read the hashed record, so no cross-tenant lookup is ever needed.
 * Only the SHA-256 of the whole code is stored. A fast hash is correct here because the secret is
 * high-entropy random data, not a human password.
 */
export type CodePrefix = 'rt' | 'inv' | 'rst';

const CODE_RE =
  /^(rt|inv|rst)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
const MAX_LENGTH = 100;

export interface GeneratedCode {
  code: string;
  hash: string;
}

export function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

export function generateCode(prefix: CodePrefix, businessId: string): GeneratedCode {
  const code = `${prefix}.${businessId.toLowerCase()}.${randomBytes(32).toString('base64url')}`;
  return { code, hash: hashCode(code) };
}

export interface ParsedCode {
  businessId: string;
  hash: string;
}

/** Returns undefined for anything that is not a well-formed code of the expected kind. */
export function parseCode(prefix: CodePrefix, raw: unknown): ParsedCode | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_LENGTH) return undefined;
  const m = CODE_RE.exec(raw);
  if (m?.[1] !== prefix || m[2] === undefined) return undefined;
  return { businessId: m[2], hash: hashCode(raw) };
}
