import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  totpNow,
} from './operator-mfa.js';

// RFC 6238 appendix B: the SHA-1 secret "12345678901234567890", 6 digits are the last 6 of the 8-digit vectors
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('TOTP', () => {
  it('matches the RFC 6238 test vectors', () => {
    expect(totpNow(RFC_SECRET, new Date(59_000))).toBe('287082');
    expect(totpNow(RFC_SECRET, new Date(1_111_111_109_000))).toBe('081804');
    expect(totpNow(RFC_SECRET, new Date(1_234_567_890_000))).toBe('005924');
  });

  it('returns the 30-second step of a valid code and tolerates one step of drift, no more', () => {
    const at = new Date(1_234_567_890_000);
    const step = Math.floor(1_234_567_890 / 30);
    expect(matchTotp(RFC_SECRET, '005924', at)).toBe(step);
    expect(matchTotp(RFC_SECRET, totpNow(RFC_SECRET, new Date(at.getTime() - 30_000)), at)).toBe(
      step - 1,
    );
    expect(matchTotp(RFC_SECRET, totpNow(RFC_SECRET, new Date(at.getTime() + 30_000)), at)).toBe(
      step + 1,
    );
    expect(
      matchTotp(RFC_SECRET, totpNow(RFC_SECRET, new Date(at.getTime() - 90_000)), at),
    ).toBeUndefined();
  });

  it('refuses malformed codes', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 3456']) {
      expect(matchTotp(RFC_SECRET, bad, new Date(59_000)), bad).toBeUndefined();
    }
  });

  it('builds an otpauth URI for authenticator apps', () => {
    const uri = otpauthUri(newTotpSecret(), 'ops@example.test');
    expect(uri).toMatch(/^otpauth:\/\/totp\//);
    expect(uri).toContain('period=30');
    expect(uri).toContain('digits=6');
  });
});

describe('secret encryption at rest', () => {
  const key = randomBytes(32);
  const id = '11111111-1111-4111-8111-111111111111';

  it('round-trips and does not contain the secret', () => {
    const enc = encryptSecret(key, id, RFC_SECRET);
    expect(enc).toMatch(/^v1\./);
    expect(enc).not.toContain(RFC_SECRET);
    expect(decryptSecret({ current: key, previous: undefined }, id, enc)).toEqual({
      secret: RFC_SECRET,
      usedPrevious: false,
    });
  });

  it('uses a fresh nonce each time', () => {
    expect(encryptSecret(key, id, RFC_SECRET)).not.toBe(encryptSecret(key, id, RFC_SECRET));
  });

  it('is bound to the operator: a copy under another operator id does not decrypt', () => {
    const enc = encryptSecret(key, id, RFC_SECRET);
    expect(
      decryptSecret(
        { current: key, previous: undefined },
        '22222222-2222-4222-8222-222222222222',
        enc,
      ),
    ).toBeUndefined();
  });

  it('refuses a wrong key, a tampered value and garbage', () => {
    const enc = encryptSecret(key, id, RFC_SECRET);
    expect(
      decryptSecret({ current: randomBytes(32), previous: undefined }, id, enc),
    ).toBeUndefined();
    const flipped = enc.slice(0, -3) + (enc.endsWith('AAA') ? 'BBB' : 'AAA');
    expect(decryptSecret({ current: key, previous: undefined }, id, flipped)).toBeUndefined();
    for (const junk of ['', 'v1.', 'v2.abcd', 'not-encrypted', 'v1.AAAA']) {
      expect(decryptSecret({ current: key, previous: undefined }, id, junk), junk).toBeUndefined();
    }
  });

  it('supports key rotation: the previous key still decrypts and says so', () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const enc = encryptSecret(oldKey, id, RFC_SECRET);
    expect(decryptSecret({ current: newKey, previous: oldKey }, id, enc)).toEqual({
      secret: RFC_SECRET,
      usedPrevious: true,
    });
    expect(decryptSecret({ current: newKey, previous: undefined }, id, enc)).toBeUndefined();
  });
});

describe('recovery codes', () => {
  it('are random, shaped xxxx-xxxx-xxxx, unique, and stored only as hashes', () => {
    const { codes, hashes } = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
    expect(hashes).toEqual(codes.map(hashRecoveryCode));
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('are matched without regard to case or dashes', () => {
    expect(hashRecoveryCode('ABCD-ef01-2345')).toBe(hashRecoveryCode('abcdef012345'));
  });
});
