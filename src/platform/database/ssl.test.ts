import { describe, expect, it } from 'vitest';
import { databaseSsl } from './ssl.js';

describe('database TLS options', () => {
  it('turns TLS off only for disable', () => {
    expect(databaseSsl({ ssl: 'disable' })).toBe(false);
  });

  it('verify-full checks the certificate, and the host name by leaving the default check in place', () => {
    expect(databaseSsl({ ssl: 'verify-full' })).toEqual({ rejectUnauthorized: true });
  });

  it('verify-full trusts a private authority when one is given', () => {
    expect(databaseSsl({ ssl: 'verify-full', sslCa: 'PEM' })).toEqual({
      rejectUnauthorized: true,
      ca: 'PEM',
    });
  });

  it('require, for local use only, encrypts without checking', () => {
    expect(databaseSsl({ ssl: 'require' })).toEqual({ rejectUnauthorized: false });
  });
});
