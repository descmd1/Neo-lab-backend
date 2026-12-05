/**
 * Login identifiers (decision D-011): an email address, or a phone number in E.164 form for staff
 * who have no email. Normalised once, here, so lookups and uniqueness are consistent.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+[1-9][0-9]{6,14}$/;

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Strips the spaces, dashes, dots and brackets people type; the result must still start with "+". */
export function normalizePhone(raw: string): string {
  return raw.replace(/[\s\-.()]/g, '');
}

export function isEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_RE.test(value);
}

export function isE164Phone(value: string): boolean {
  return PHONE_RE.test(value);
}

/** Normalises whatever a user typed in the "email or phone" login box. */
export function normalizeIdentifier(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.includes('@') ? normalizeEmail(trimmed) : normalizePhone(trimmed);
}
