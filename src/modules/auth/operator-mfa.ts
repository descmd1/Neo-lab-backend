import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

/**
 * Operator multi-factor helpers: TOTP (RFC 6238, via the `otpauth` library) and encryption of the TOTP
 * secret at rest. The encryption key comes from the environment (OPERATOR_MFA_KEY), never from the
 * database, so a database copy alone does not reveal anyone's authenticator secret. It does NOT protect
 * against a fully compromised application server, which holds both the key and the ciphertext.
 */
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Codes from one step either side of now are accepted (clock drift); each step is usable once. */
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 10;
const FORMAT = 'v1';

export interface MfaKeys {
  current: Buffer;
  previous: Buffer | undefined;
}

export function encryptSecret(key: Buffer, operatorId: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(operatorId, 'utf8')); // a secret copied to another operator's row will not decrypt
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${FORMAT}.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

function tryDecrypt(key: Buffer, operatorId: string, packed: Buffer): string | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0, 12));
    decipher.setAAD(Buffer.from(operatorId, 'utf8'));
    decipher.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** The secret, and whether the previous key was needed (the caller then re-encrypts with the current one). */
export function decryptSecret(
  keys: MfaKeys,
  operatorId: string,
  stored: string,
): { secret: string; usedPrevious: boolean } | undefined {
  const [format, body] = stored.split('.');
  if (format !== FORMAT || body === undefined) return undefined;
  const packed = Buffer.from(body, 'base64');
  if (packed.length < 29) return undefined;
  const now = tryDecrypt(keys.current, operatorId, packed);
  if (now !== undefined) return { secret: now, usedPrevious: false };
  if (keys.previous === undefined) return undefined;
  const old = tryDecrypt(keys.previous, operatorId, packed);
  return old === undefined ? undefined : { secret: old, usedPrevious: true };
}

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

function totpFor(secret: string, account: string): TOTP {
  return new TOTP({
    issuer: 'Afro Food Operator',
    label: account,
    algorithm: 'SHA1', // the algorithm every authenticator app supports
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    secret: Secret.fromBase32(secret),
  });
}

export function otpauthUri(secret: string, account: string): string {
  return totpFor(secret, account).toString();
}

/**
 * The 30-second step the code belongs to, or undefined when it is wrong or outside the window. The
 * caller must still refuse a step that was already used (`operator_credential.totp_last_step`).
 */
export function matchTotp(secret: string, code: string, at: Date): number | undefined {
  if (!/^[0-9]{6}$/.test(code)) return undefined;
  const delta = totpFor(secret, 'x').validate({
    token: code,
    timestamp: at.getTime(),
    window: TOTP_WINDOW,
  });
  if (delta === null) return undefined;
  return Math.floor(at.getTime() / 1000 / TOTP_PERIOD_SECONDS) + delta;
}

/** Test and tooling helper: the code an authenticator would show at `at`. */
export function totpNow(secret: string, at: Date): string {
  return totpFor(secret, 'x').generate({ timestamp: at.getTime() });
}

/** One-time recovery codes: shown once, only their SHA-256 is stored. Format xxxx-xxxx-xxxx (60 random bits). */
export function newRecoveryCodes(): { codes: string[]; hashes: string[] } {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = randomBytes(8).toString('hex').slice(0, 12);
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  });
  return { codes, hashes: codes.map(hashRecoveryCode) };
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256')
    .update(code.toLowerCase().replace(/[^0-9a-f]/g, ''), 'utf8')
    .digest('hex');
}
