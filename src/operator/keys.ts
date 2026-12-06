import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

/**
 * Operator identity. Each operator owns an Ed25519 key pair that they generate on their own
 * machine. The database stores the PUBLIC key only. The private key lives in a file encrypted with
 * the operator's passphrase (scrypt + AES-256-GCM) and is never sent anywhere. An action is
 * attributed to an operator only if it carries a signature that verifies against that operator's
 * registered public key, so holding the shared database credential proves nothing about who acted.
 */

export class KeyError extends Error {}

export interface OperatorKey {
  privateKey: KeyObject;
  /** base64 of the SubjectPublicKeyInfo DER (60 characters for Ed25519) */
  publicKey: string;
  /** SHA-256 of that DER, lower-case hex: what two people compare out of band */
  fingerprint: string;
}

export const MIN_PASSPHRASE_LENGTH = 14;
const SCRYPT_N = 2 ** 17;
const SCRYPT_MAX_N = 2 ** 20;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

function spkiOf(privateKey: KeyObject): Buffer {
  return createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
}

export function fingerprintOf(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
}

/** Groups a fingerprint for reading aloud: `ab12 cd34 ...` */
export function formatFingerprint(fingerprint: string): string {
  return (fingerprint.match(/.{1,4}/g) ?? []).join(' ');
}

export function operatorKeyFrom(privateKey: KeyObject): OperatorKey {
  const publicKey = spkiOf(privateKey).toString('base64');
  return { privateKey, publicKey, fingerprint: fingerprintOf(publicKey) };
}

export function generateOperatorKey(): OperatorKey {
  return operatorKeyFrom(generateKeyPairSync('ed25519').privateKey);
}

/** True for a canonical base64 Ed25519 SubjectPublicKeyInfo. */
export function isOperatorPublicKey(publicKey: string): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    return (
      key.asymmetricKeyType === 'ed25519' &&
      key.export({ type: 'spki', format: 'der' }).toString('base64') === publicKey
    );
  } catch {
    return false;
  }
}

export function checkPassphrase(passphrase: string): void {
  if (Array.from(passphrase).length < MIN_PASSPHRASE_LENGTH) {
    throw new KeyError(`The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
}

/** The text of a key file. `cost` is only lowered by tests; the file records the cost it used. */
export function encryptOperatorKey(
  key: OperatorKey,
  passphrase: string,
  cost: number = SCRYPT_N,
): string {
  checkPassphrase(passphrase);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const derived = scryptSync(passphrase.normalize('NFKC'), salt, 32, {
    N: cost,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 256 * 1024 * 1024,
  });
  const cipher = createCipheriv('aes-256-gcm', derived, iv);
  const der = key.privateKey.export({ type: 'pkcs8', format: 'der' });
  const ct = Buffer.concat([cipher.update(der), cipher.final()]);
  return `${JSON.stringify(
    {
      v: 1,
      kdf: 'scrypt',
      n: cost,
      r: SCRYPT_R,
      p: SCRYPT_P,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
      // not secret; lets a person confirm which key a file holds without the passphrase
      publicKey: key.publicKey,
      fingerprint: key.fingerprint,
    },
    null,
    2,
  )}\n`;
}

export function decryptOperatorKey(fileText: string, passphrase: string): OperatorKey {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(fileText) as Record<string, unknown>;
  } catch {
    throw new KeyError('That is not an operator key file.');
  }
  const b64 = (name: string): Buffer => {
    const v = doc[name];
    if (typeof v !== 'string') throw new KeyError('That is not an operator key file.');
    return Buffer.from(v, 'base64');
  };
  const n = doc.n;
  if (
    doc.v !== 1 ||
    doc.kdf !== 'scrypt' ||
    typeof n !== 'number' ||
    !Number.isInteger(n) ||
    n < 2 ** 10 ||
    n > SCRYPT_MAX_N ||
    (n & (n - 1)) !== 0 ||
    doc.r !== SCRYPT_R ||
    doc.p !== SCRYPT_P
  ) {
    throw new KeyError('That is not an operator key file.');
  }
  try {
    const derived = scryptSync(passphrase.normalize('NFKC'), b64('salt'), 32, {
      N: n,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: 1024 * 1024 * 1024,
    });
    const decipher = createDecipheriv('aes-256-gcm', derived, b64('iv'));
    decipher.setAuthTag(b64('tag'));
    const der = Buffer.concat([decipher.update(b64('ct')), decipher.final()]);
    const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
    return operatorKeyFrom(privateKey);
  } catch {
    // one message for a wrong passphrase and for a damaged file
    throw new KeyError('Wrong passphrase, or the key file is damaged.');
  }
}

export function signText(key: OperatorKey, text: string): string {
  return sign(null, Buffer.from(text, 'utf8'), key.privateKey).toString('base64');
}

export function verifyText(publicKey: string, text: string, signature: string): boolean {
  try {
    return verify(
      null,
      Buffer.from(text, 'utf8'),
      createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }),
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

/** Stable JSON (sorted keys, dates as ISO text) so a signed text can be rebuilt and compared. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, norm(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
