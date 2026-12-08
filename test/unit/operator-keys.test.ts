import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  checkPassphrase,
  decryptOperatorKey,
  encryptOperatorKey,
  fingerprintOf,
  formatFingerprint,
  generateOperatorKey,
  isOperatorPublicKey,
  KeyError,
  signText,
  verifyText,
} from '../../src/operator/keys.js';

const PASS = 'correct horse battery staple';
// the key file records its own cost; tests use the lowest accepted one to stay fast
const FAST = 2 ** 10;

describe('operator keys', () => {
  it('generates distinct Ed25519 keys with a 64-hex fingerprint of the public key', () => {
    const a = generateOperatorKey();
    const b = generateOperatorKey();
    expect(a.publicKey).not.toBe(b.publicKey);
    expect(a.publicKey).toMatch(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fingerprint).toBe(fingerprintOf(a.publicKey));
    expect(formatFingerprint(a.fingerprint).split(' ')).toHaveLength(16);
  });

  it('signs and verifies, and rejects a changed text, a changed signature and another key', () => {
    const a = generateOperatorKey();
    const b = generateOperatorKey();
    const sig = signText(a, 'approve request 1');
    expect(verifyText(a.publicKey, 'approve request 1', sig)).toBe(true);
    expect(verifyText(a.publicKey, 'approve request 2', sig)).toBe(false);
    expect(verifyText(b.publicKey, 'approve request 1', sig)).toBe(false);
    const flipped = Buffer.from(sig, 'base64');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(verifyText(a.publicKey, 'approve request 1', flipped.toString('base64'))).toBe(false);
    expect(verifyText('garbage', 'x', sig)).toBe(false);
  });

  it('accepts only a canonical Ed25519 public key', () => {
    const good = generateOperatorKey().publicKey;
    expect(isOperatorPublicKey(good)).toBe(true);
    expect(isOperatorPublicKey('')).toBe(false);
    expect(isOperatorPublicKey('not base64 !!')).toBe(false);
    expect(isOperatorPublicKey(good.slice(0, -4))).toBe(false);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64');
    expect(isOperatorPublicKey(rsa)).toBe(false);
  });
});

describe('operator key files', () => {
  it('round-trips with the right passphrase and yields the same identity', () => {
    const key = generateOperatorKey();
    const text = encryptOperatorKey(key, PASS, FAST);
    const back = decryptOperatorKey(text, PASS);
    expect(back.fingerprint).toBe(key.fingerprint);
    expect(verifyText(key.publicKey, 'x', signText(back, 'x'))).toBe(true);
  });

  it('does not contain the private key in the clear', () => {
    const key = generateOperatorKey();
    const der = key.privateKey.export({ type: 'pkcs8', format: 'der' });
    const text = encryptOperatorKey(key, PASS, FAST);
    expect(text).not.toContain(der.toString('base64'));
    expect(text).not.toContain(der.subarray(-32).toString('base64'));
    expect(text).not.toContain(PASS);
  });

  it('a wrong passphrase and a damaged file give the same answer', () => {
    const text = encryptOperatorKey(generateOperatorKey(), PASS, FAST);
    expect(() => decryptOperatorKey(text, 'a different passphrase!')).toThrow(
      /Wrong passphrase, or the key file is damaged/,
    );
    const doc = JSON.parse(text) as { ct: string };
    const ct = Buffer.from(doc.ct, 'base64');
    ct[0] = (ct[0] ?? 0) ^ 1;
    doc.ct = ct.toString('base64');
    expect(() => decryptOperatorKey(JSON.stringify(doc), PASS)).toThrow(KeyError);
  });

  it('refuses a file that is not a key file, or asks for an absurd cost', () => {
    expect(() => decryptOperatorKey('not json', PASS)).toThrow(/not an operator key file/);
    expect(() => decryptOperatorKey('{}', PASS)).toThrow(/not an operator key file/);
    const doc = JSON.parse(encryptOperatorKey(generateOperatorKey(), PASS, FAST)) as Record<
      string,
      unknown
    >;
    expect(() => decryptOperatorKey(JSON.stringify({ ...doc, n: 2 ** 30 }), PASS)).toThrow(
      /not an operator key file/,
    );
    expect(() => decryptOperatorKey(JSON.stringify({ ...doc, n: 3000 }), PASS)).toThrow(
      /not an operator key file/,
    );
  });

  it('requires a passphrase of at least 14 characters', () => {
    expect(() => {
      checkPassphrase('short');
    }).toThrow(/at least 14/);
    expect(() => encryptOperatorKey(generateOperatorKey(), 'thirteen-char', FAST)).toThrow(
      KeyError,
    );
    expect(() => {
      checkPassphrase('fourteen-chars!');
    }).not.toThrow();
  });
});

describe('canonicalJson', () => {
  it('is independent of key order, drops undefined and renders dates as ISO text', () => {
    const a = canonicalJson({ b: 1, a: { d: new Date(0), c: undefined, e: [2, { z: 1, y: 2 }] } });
    const b = canonicalJson({ a: { e: [2, { y: 2, z: 1 }], d: new Date(0) }, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"d":"1970-01-01T00:00:00.000Z","e":[2,{"y":2,"z":1}]},"b":1}');
  });
});
