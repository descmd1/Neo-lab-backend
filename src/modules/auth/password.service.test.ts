import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';
import {
  assertPasswordPolicy,
  checkPasswordPolicy,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PasswordService,
  VERIFY_LIMITS,
} from './password.service.js';

// Cheap parameters keep the suite fast; production floors are enforced by the env schema tests.
function service(argon2 = { memoryKiB: 64, passes: 1, parallelism: 1 }): PasswordService {
  return new PasswordService({ auth: { argon2 } } as unknown as AppConfig);
}

describe('PasswordService hashing', () => {
  const svc = service();

  it('produces an argon2id PHC string and never contains the password', async () => {
    const hash = await svc.hash('correct-horse-battery-staple');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=64,t=1,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(hash).not.toContain('correct-horse');
  });

  it('salts: hashing the same password twice gives different strings that both verify', async () => {
    const a = await svc.hash('same-password-123');
    const b = await svc.hash('same-password-123');
    expect(a).not.toBe(b);
    expect(await svc.verify('same-password-123', a)).toBe(true);
    expect(await svc.verify('same-password-123', b)).toBe(true);
  });

  it('rejects a wrong password, including near misses', async () => {
    const hash = await svc.hash('Tr0ub4dor&3-long');
    for (const wrong of [
      '',
      'tr0ub4dor&3-long',
      'Tr0ub4dor&3-lon',
      'Tr0ub4dor&3-long ',
      'x'.repeat(200),
    ]) {
      expect(await svc.verify(wrong, hash), JSON.stringify(wrong)).toBe(false);
    }
  });

  it('treats visually identical passwords as equal (NFKC): composed vs decomposed, full-width', async () => {
    const hash = await svc.hash('café-au-lait-2024'); // é precomposed
    expect(await svc.verify('café-au-lait-2024', hash)).toBe(true); // e + combining acute
    const fullWidth = await svc.hash('ｐａｓｓｗｏｒｄ-ｗｉｄｅ');
    expect(await svc.verify('password-wide', fullWidth)).toBe(true);
  });

  it('handles non-ASCII and very long input without throwing', async () => {
    const hash = await svc.hash('пароль-密码-🔐-long-enough');
    expect(await svc.verify('пароль-密码-🔐-long-enough', hash)).toBe(true);
    expect(await svc.verify('a'.repeat(10_000), hash)).toBe(false);
  });
});

describe('PasswordService.verify with hostile or damaged hash strings', () => {
  const svc = service();
  const SALT = 'c2FsdHNhbHRzYWx0c2FsdA';
  const TAG = 'A'.repeat(43);
  const phc = (m: number, t: number, p: number) =>
    `$argon2id$v=19$m=${m},t=${t},p=${p}$${SALT}$${TAG}`;

  it.each([
    ['empty', ''],
    ['plain text', 'not-a-hash'],
    ['bcrypt', '$2b$12$abcdefghijklmnopqrstuuMXn3LUv5sHq4YwK3Nwv0v3f5mZ6u0hW'],
    ['argon2i, not argon2id', `$argon2i$v=19$m=64,t=1,p=1$${SALT}$${TAG}`],
    ['old argon2 version', `$argon2id$v=16$m=64,t=1,p=1$${SALT}$${TAG}`],
    ['missing segments', '$argon2id$v=19$m=64,t=1,p=1'],
    ['non-numeric parameters', `$argon2id$v=19$m=x,t=1,p=1$${SALT}$${TAG}`],
    ['trailing junk', `${phc(64, 1, 1)}\n`],
    ['salt too short', `$argon2id$v=19$m=64,t=1,p=1$abc$${TAG}`],
  ])('returns false for %s', async (_label, hash) => {
    expect(await svc.verify('whatever-password', hash)).toBe(false);
  });

  it('refuses parameters above the safety limits instead of doing the work', async () => {
    const started = Date.now();
    expect(await svc.verify('x', phc(VERIFY_LIMITS.memoryKiB + 1, 1, 1))).toBe(false);
    expect(await svc.verify('x', phc(99_999_999, 1, 1))).toBe(false); // ~95 GiB
    expect(await svc.verify('x', phc(64, VERIFY_LIMITS.passes + 1, 1))).toBe(false);
    expect(await svc.verify('x', phc(64 * 17, 1, VERIFY_LIMITS.parallelism + 1))).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('refuses zero passes, zero lanes and memory below 8 KiB per lane', async () => {
    expect(await svc.verify('x', phc(64, 0, 1))).toBe(false);
    expect(await svc.verify('x', phc(64, 1, 0))).toBe(false);
    expect(await svc.verify('x', phc(7, 1, 1))).toBe(false);
    expect(await svc.verify('x', phc(15, 1, 2))).toBe(false);
  });

  it('still verifies a legitimate hash at exactly the upper limits’ neighbourhood (16 lanes)', async () => {
    const strong = service({ memoryKiB: 8 * 16, passes: 1, parallelism: 16 });
    const hash = await strong.hash('lanes-test-password');
    expect(await strong.verify('lanes-test-password', hash)).toBe(true);
  });

  it('a hash with a tampered tag fails', async () => {
    const hash = await svc.hash('tamper-test-password');
    const parts = hash.split('$');
    const tag = parts[5] ?? '';
    parts[5] = (tag.startsWith('A') ? 'B' : 'A') + tag.slice(1);
    expect(await svc.verify('tamper-test-password', parts.join('$'))).toBe(false);
  });
});

describe('PasswordService.needsRehash', () => {
  const current = service({ memoryKiB: 128, passes: 2, parallelism: 1 });

  it('is false for a hash made with the current parameters', async () => {
    expect(current.needsRehash(await current.hash('rehash-password-1'))).toBe(false);
  });

  it('is true for weaker memory, fewer passes or a different lane count', async () => {
    expect(
      current.needsRehash(
        await service({ memoryKiB: 64, passes: 2, parallelism: 1 }).hash('rehash-password-1'),
      ),
    ).toBe(true);
    expect(
      current.needsRehash(
        await service({ memoryKiB: 128, passes: 1, parallelism: 1 }).hash('rehash-password-1'),
      ),
    ).toBe(true);
    expect(
      current.needsRehash(
        await service({ memoryKiB: 128, passes: 2, parallelism: 2 }).hash('rehash-password-1'),
      ),
    ).toBe(true);
  });

  it('is false for a hash that is stronger than required (never downgrade)', async () => {
    expect(
      current.needsRehash(
        await service({ memoryKiB: 256, passes: 3, parallelism: 1 }).hash('rehash-password-1'),
      ),
    ).toBe(false);
  });

  it('is true for anything that is not a recognisable hash', () => {
    expect(current.needsRehash('garbage')).toBe(true);
    expect(current.needsRehash('')).toBe(true);
  });
});

describe('PasswordService.verifyAgainstDummy', () => {
  it('resolves without throwing and can be repeated (the dummy hash is cached)', async () => {
    const svc = service();
    await expect(svc.verifyAgainstDummy('anything')).resolves.toBeUndefined();
    await expect(svc.verifyAgainstDummy('anything else')).resolves.toBeUndefined();
  });
});

describe('password policy', () => {
  it('accepts the length boundaries (counted in characters, not bytes)', () => {
    expect(checkPasswordPolicy('a1b2c3d4e5'.slice(0, PASSWORD_MIN_LENGTH))).toBeUndefined();
    expect(checkPasswordPolicy('q9w8e7r6t5'.repeat(1).slice(0, 9))).toBe('passwordLength');
    expect(checkPasswordPolicy(`${'ab'.repeat(PASSWORD_MAX_LENGTH / 2 - 1)}xy`)).toBeUndefined();
    expect(checkPasswordPolicy('ab'.repeat(PASSWORD_MAX_LENGTH / 2) + 'x')).toBe('passwordLength');
  });

  it('counts an emoji or accented letter as one character', () => {
    expect(checkPasswordPolicy('🔐🔑🔒🔓🔏🔐🔑🔒🔓🔏')).toBeUndefined(); // 10 code points, 40 bytes
    expect(checkPasswordPolicy('🔐🔑🔒🔓🔏🔐🔑🔒🔓')).toBe('passwordLength'); // 9 code points
  });

  it('rejects common passwords case-insensitively, and single repeated characters', () => {
    expect(checkPasswordPolicy('Password123')).toBe('passwordCommon');
    expect(checkPasswordPolicy('QWERTYUIOP')).toBe('passwordCommon');
    expect(checkPasswordPolicy('aaaaaaaaaaaa')).toBe('passwordCommon');
    expect(checkPasswordPolicy('0000000000')).toBe('passwordCommon');
  });

  it('rejects a password that contains the account’s own identifiers', () => {
    const ctx = ['ada@example.com', '+2348012345678', 'Ada Obi'];
    expect(checkPasswordPolicy('ADA@example.com-2024', ctx)).toBe('passwordSimilarToAccount');
    expect(checkPasswordPolicy('x+2348012345678x', ctx)).toBe('passwordSimilarToAccount');
    expect(checkPasswordPolicy('my-ada obi-secret', ctx)).toBe('passwordSimilarToAccount');
    expect(checkPasswordPolicy('unrelated-phrase-99', ctx)).toBeUndefined();
  });

  it('ignores very short context values (they would reject too much)', () => {
    expect(checkPasswordPolicy('contains-abc-inside', ['abc'])).toBeUndefined();
  });

  it('the first broken rule is reported: length before common before similarity', () => {
    expect(checkPasswordPolicy('short', ['short'])).toBe('passwordLength');
  });

  it('assertPasswordPolicy throws the standard validation error naming the field and rule, never the value', () => {
    const secret = 'letmein1234';
    try {
      assertPasswordPolicy('newPassword', secret);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiException);
      const e = error as ApiException;
      expect(e.code).toBe('validation_failed');
      expect(JSON.stringify(e.details)).toContain('newPassword');
      expect(JSON.stringify(e.details)).toContain('passwordCommon');
      expect(JSON.stringify(e.details)).not.toContain(secret);
    }
    expect(() => {
      assertPasswordPolicy('newPassword', 'a-perfectly-fine-passphrase');
    }).not.toThrow();
  });
});
