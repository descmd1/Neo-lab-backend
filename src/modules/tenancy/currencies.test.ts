import { describe, expect, it } from 'vitest';
import { isValidTimezone, SUPPORTED_CURRENCIES } from './currencies.js';

describe('isValidTimezone', () => {
  it.each([
    'UTC',
    'Africa/Lagos',
    'Africa/Accra',
    'Europe/London',
    'America/Argentina/Buenos_Aires',
    'Etc/GMT+1',
  ])('accepts %s', (zone) => {
    expect(isValidTimezone(zone)).toBe(true);
  });

  it.each([
    '',
    'Lagos',
    'Mars/Olympus_Mons',
    '+01:00',
    '-05:00',
    'GMT+1',
    'africa lagos',
    'Africa/',
    '/Africa/Lagos',
    'Africa/Lagos; DROP TABLE business',
    '../../etc/passwd',
    'A'.repeat(300),
  ])('rejects %j', (zone) => {
    expect(isValidTimezone(zone)).toBe(false);
  });
});

describe('SUPPORTED_CURRENCIES', () => {
  it('are three-letter upper-case ISO codes with no duplicates', () => {
    for (const c of SUPPORTED_CURRENCIES) expect(c).toMatch(/^[A-Z]{3}$/);
    expect(new Set(SUPPORTED_CURRENCIES).size).toBe(SUPPORTED_CURRENCIES.length);
  });

  it('include the launch markets', () => {
    expect(SUPPORTED_CURRENCIES).toEqual(expect.arrayContaining(['NGN', 'GHS', 'GBP']));
  });
});
