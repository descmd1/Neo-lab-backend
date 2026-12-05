import { describe, expect, it } from 'vitest';
import {
  isE164Phone,
  isEmail,
  normalizeEmail,
  normalizeIdentifier,
  normalizePhone,
} from './identifiers.js';

describe('normalizeEmail', () => {
  it('trims and lower-cases', () => {
    expect(normalizeEmail('  Ada.Obi@Example.COM ')).toBe('ada.obi@example.com');
  });
});

describe('normalizePhone', () => {
  it.each([
    ['+234 801 234 5678', '+2348012345678'],
    ['+234-801-234-5678', '+2348012345678'],
    ['+44 (0)20 7946 0958', '+4402079460958'],
    ['+1.415.555.2671', '+14155552671'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  it('does not invent a country code', () => {
    expect(normalizePhone('0801 234 5678')).toBe('08012345678');
  });
});

describe('normalizeIdentifier', () => {
  it('treats anything with @ as an email', () => {
    expect(normalizeIdentifier('  Ada@Example.com ')).toBe('ada@example.com');
  });

  it('treats everything else as a phone number', () => {
    expect(normalizeIdentifier(' +234 801 234 5678 ')).toBe('+2348012345678');
  });

  it('is idempotent', () => {
    for (const raw of ['Ada@Example.com', '+234 801 234 5678']) {
      const once = normalizeIdentifier(raw);
      expect(normalizeIdentifier(once)).toBe(once);
    }
  });
});

describe('isEmail', () => {
  it.each(['a@b.co', 'ada.obi+shop@example.com', 'x@sub.domain.org'])('accepts %s', (v) => {
    expect(isEmail(v)).toBe(true);
  });

  it.each(['', 'plain', '@b.co', 'a@', 'a@b', 'a b@c.de', 'a@b c.de', 'a@@b.co'])(
    'rejects %j',
    (v) => {
      expect(isEmail(v)).toBe(false);
    },
  );

  it('rejects addresses longer than 254 characters', () => {
    expect(isEmail(`${'a'.repeat(250)}@b.co`)).toBe(false);
    expect(isEmail(`${'a'.repeat(240)}@b.co`)).toBe(true);
  });
});

describe('isE164Phone', () => {
  it.each(['+2348012345678', '+14155552671', '+1234567'])('accepts %s', (v) => {
    expect(isE164Phone(v)).toBe(true);
  });

  it.each([
    '',
    '08012345678',
    '2348012345678',
    '+0123456789',
    '+123456',
    '+1234567890123456',
    '+23480abc5678',
    '+234 801',
  ])('rejects %j', (v) => {
    expect(isE164Phone(v)).toBe(false);
  });
});
