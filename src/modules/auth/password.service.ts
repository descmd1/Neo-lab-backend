import { Inject, Injectable } from '@nestjs/common';
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';

const TAG_LENGTH = 32;
const SALT_LENGTH = 16;
const PHC_RE =
  /^\$argon2id\$v=19\$m=(\d{1,8}),t=(\d{1,3}),p=(\d{1,3})\$([A-Za-z0-9+/]{16,64})\$([A-Za-z0-9+/]{32,128})$/;

/**
 * Upper bounds on the cost a stored hash may ask for. A hash string comes from the database; if a
 * row were ever corrupted or tampered with to claim, say, 90 GB of memory, verifying it must fail
 * fast instead of exhausting the server.
 */
export const VERIFY_LIMITS = { memoryKiB: 1_048_576, passes: 20, parallelism: 16 } as const;

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/** Passwords that are rejected outright whatever their length (lower-case comparison). */
const COMMON_PASSWORDS = new Set([
  'password12',
  'password123',
  'password1234',
  'passw0rd123',
  '1234567890',
  '12345678910',
  '0123456789',
  'qwertyuiop',
  'qwerty12345',
  'iloveyou123',
  'welcome1234',
  'abcdefghij',
  'letmein1234',
  'admin12345',
]);

/** Passwords are compared as NFKC so the same visible password always hashes the same way. */
function prepare(password: string): Buffer {
  return Buffer.from(password.normalize('NFKC'), 'utf8');
}

function derive(
  message: Buffer,
  salt: Buffer,
  p: { memoryKiB: number; passes: number; parallelism: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message,
        nonce: salt,
        parallelism: p.parallelism,
        tagLength: TAG_LENGTH,
        memory: p.memoryKiB,
        passes: p.passes,
      },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      },
    );
  });
}

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
const fromB64 = (s: string) => Buffer.from(s, 'base64');

export type PasswordPolicyRule = 'passwordLength' | 'passwordCommon' | 'passwordSimilarToAccount';

/**
 * Returns the first rule the password breaks, or undefined. `context` is the account's own
 * identifiers (email, phone, name): a password equal to one of them is rejected.
 */
export function checkPasswordPolicy(
  password: string,
  context: readonly string[] = [],
): PasswordPolicyRule | undefined {
  const length = Array.from(password.normalize('NFKC')).length;
  if (length < PASSWORD_MIN_LENGTH || length > PASSWORD_MAX_LENGTH) return 'passwordLength';
  const lower = password.normalize('NFKC').toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/u.test(lower)) return 'passwordCommon';
  for (const c of context) {
    const needle = c.normalize('NFKC').toLowerCase().trim();
    if (needle.length >= 4 && (lower === needle || lower.includes(needle))) {
      return 'passwordSimilarToAccount';
    }
  }
  return undefined;
}

const POLICY_MESSAGES: Record<PasswordPolicyRule, string> = {
  passwordLength: `Use between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`,
  passwordCommon: 'That password is too easy to guess. Choose a longer or less common one.',
  passwordSimilarToAccount:
    'The password must not contain your name, email address or phone number.',
};

/** Throws the standard validation error (field + rule, never the value) if the password is weak. */
export function assertPasswordPolicy(
  field: string,
  password: string,
  context: readonly string[] = [],
): void {
  const rule = checkPasswordPolicy(password, context);
  if (rule !== undefined) {
    throw new ApiException('validation_failed', undefined, [
      { field, rule, message: POLICY_MESSAGES[rule] },
    ]);
  }
}

/** Argon2id hashing in PHC string format, using Node's built-in implementation. */
@Injectable()
export class PasswordService {
  private readonly params: { memoryKiB: number; passes: number; parallelism: number };
  private dummy: Promise<string> | undefined;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.params = config.auth.argon2;
  }

  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_LENGTH);
    const key = await derive(prepare(password), salt, this.params);
    const { memoryKiB: m, passes: t, parallelism: p } = this.params;
    return `$argon2id$v=19$m=${m},t=${t},p=${p}$${b64(salt)}$${b64(key)}`;
  }

  /** Constant-time comparison. A malformed or foreign hash string simply fails verification. */
  async verify(password: string, phc: string): Promise<boolean> {
    const m = PHC_RE.exec(phc);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) return false;
    if (m[4] === undefined || m[5] === undefined) return false;
    const params = { memoryKiB: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
    if (params.memoryKiB < 8 * params.parallelism) return false;
    if (
      params.memoryKiB > VERIFY_LIMITS.memoryKiB ||
      params.passes > VERIFY_LIMITS.passes ||
      params.parallelism > VERIFY_LIMITS.parallelism ||
      params.passes < 1 ||
      params.parallelism < 1
    ) {
      return false;
    }
    const expected = fromB64(m[5]);
    let actual: Buffer;
    try {
      actual = await derive(prepare(password), fromB64(m[4]), params);
    } catch {
      return false;
    }
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  /** True when the stored hash was made with weaker parameters than the current configuration. */
  needsRehash(phc: string): boolean {
    const m = PHC_RE.exec(phc);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) return true;
    return (
      Number(m[1]) < this.params.memoryKiB ||
      Number(m[2]) < this.params.passes ||
      Number(m[3]) !== this.params.parallelism
    );
  }

  /**
   * Spends the same time as a real verification. Called when the login identifier is unknown so
   * response time does not reveal whether an account exists.
   */
  async verifyAgainstDummy(password: string): Promise<void> {
    this.dummy ??= this.hash(randomBytes(16).toString('hex'));
    await this.verify(password, await this.dummy);
  }
}
