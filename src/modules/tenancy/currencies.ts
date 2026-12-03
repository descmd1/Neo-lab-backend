/**
 * Currencies a business can be created with (the launch markets). A test asserts this list equals
 * the `currency` reference table, so the two cannot drift apart.
 */
export const SUPPORTED_CURRENCIES = ['NGN', 'GHS', 'GBP', 'USD', 'EUR'] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

/**
 * An IANA zone name such as Africa/Lagos or UTC. Offsets like "+01:00" are not zones (they have no
 * daylight-saving rules), so they are rejected even though Intl would accept them. The database
 * has the final say (it checks against its own zone table).
 */
const IANA_SHAPE = /^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/;

export function isValidTimezone(value: string): boolean {
  if (!IANA_SHAPE.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
