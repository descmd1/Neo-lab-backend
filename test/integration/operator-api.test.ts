import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disableOperator, setOperatorCredentials } from '../../src/operator/commands.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { parseConfig } from '../../src/platform/config/env.schema.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';
import { insertOperator, newOperator } from '../support/operators.js';
import {
  BASE,
  firstSignIn,
  opHeaders,
  provisionWebOperator,
  signIn,
  testMfaKey,
  totpNow,
  type ActiveOperator,
} from '../support/operator-web.js';

/**
 * Platform Operator dashboard backend (D-071): password + TOTP sessions, invitations, audit, and the
 * separation from business users. Every request comes from its own address so one test's failed attempts
 * never throttle another; the rate-limit tests have their own addresses or application instance.
 */
let api: Api;
let ipCounter = 0;
const nextIp = () => `10.7.${(ipCounter >> 8) & 255}.${(ipCounter++ & 255) + 1}`;
const call: Api['call'] = (method, url, options = {}) =>
  api.call(method, url, { ip: nextIp(), ...options });
const INV = `${BASE}/registration-invites`;

beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

interface Invite {
  id: string;
  email: string;
  status: string;
  code?: string;
  expiresAt: string;
  createdAt: string;
  issuedBy: string;
}

async function newActive(): Promise<ActiveOperator> {
  return firstSignIn(api, await provisionWebOperator(api), undefined, nextIp());
}

const create = (op: { token: string }, email: string, days?: number) =>
  call('POST', INV, {
    headers: opHeaders(op.token),
    body: { email, ...(days === undefined ? {} : { validityDays: days }) },
  });

const register = (email: string, code: string) =>
  call('POST', '/auth/register', {
    body: {
      businessName: 'Demo Foods',
      currency: 'NGN',
      timezone: 'Africa/Lagos',
      ownerName: 'Ada Okafor',
      email,
      password: STRONG_PASSWORD,
      registrationCode: code,
    },
  });

describe('operator sign-in: provisioning, password, authenticator', () => {
  it('walks the first sign-in: temporary password, own password, enrolment, active session', async () => {
    const op = await provisionWebOperator(api);
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.temporaryPassword },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers['cache-control']).toBe('no-store');
    const pending = login.json<{ status: string; sessionToken: string }>();
    expect(pending.status).toBe('password_change_required');
    expect(pending.sessionToken).toMatch(/^ops\.[A-Za-z0-9_-]{43}$/);
    // a pending session can do nothing but finish its step
    expect((await call('GET', INV, { headers: opHeaders(pending.sessionToken) })).statusCode).toBe(
      401,
    );
    const me = await call('GET', `${BASE}/me`, { headers: opHeaders(pending.sessionToken) });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ stage: string; handle: string }>()).toMatchObject({
      stage: 'password_change',
      handle: op.handle,
    });
    const active = await firstSignIn(api, op, undefined, nextIp());
    expect(active.recoveryCodes).toHaveLength(10);
    const meActive = await call('GET', `${BASE}/me`, { headers: opHeaders(active.token) });
    expect(meActive.json<{ stage: string }>().stage).toBe('active');
    expect(
      (await call('GET', `${BASE}/me`, { headers: opHeaders('ops.' + 'A'.repeat(43)) })).statusCode,
    ).toBe(401);
  });

  it('stores the password hashed, the authenticator secret encrypted and recovery codes hashed', async () => {
    const op = await newActive();
    const [row] = await ownerQuery<{
      password_hash: string;
      totp_secret_enc: string;
      recovery_code_hashes: string[];
      totp_enrolled_at: Date;
    }>(
      'SELECT password_hash, totp_secret_enc, recovery_code_hashes, totp_enrolled_at FROM operator_credential WHERE operator_id = $1',
      [op.operatorId],
    );
    expect(row?.password_hash).toMatch(/^\$argon2id\$/);
    expect(row?.totp_secret_enc).toMatch(/^v1\./);
    expect(row?.totp_secret_enc).not.toContain(op.totpSecret);
    expect(JSON.stringify(row)).not.toContain(op.password);
    expect(row?.recovery_code_hashes).toHaveLength(10);
    for (const code of op.recoveryCodes) expect(JSON.stringify(row)).not.toContain(code);
    expect(row?.totp_enrolled_at).toBeTruthy();
  });

  it('refuses a wrong password, an unknown operator and a disabled operator', async () => {
    const op = await provisionWebOperator(api);
    for (const body of [
      { email: op.email, password: 'definitely-wrong-password' },
      { email: 'nobody@ops.example.test', password: 'whatever-password-1' },
    ]) {
      const res = await call('POST', `${BASE}/auth/login`, { body });
      expect(res.statusCode).toBe(401);
      expect(res.json<{ code: string }>().code).toBe('invalid_credentials');
    }
    expect(
      await ownerQuery('SELECT 1 FROM operator_session WHERE operator_id = $1', [op.operatorId]),
    ).toHaveLength(0);
    const refused = await ownerQuery<{ n: string }>(
      `SELECT count(*) n FROM operator_audit WHERE operator_id = $1 AND action = 'operator.session_login_refused'`,
      [op.operatorId],
    );
    expect(Number(refused[0]?.n)).toBe(1);
    const active = await newActive();
    await ownerQuery(
      `UPDATE operator_account SET status = 'disabled', disabled_at = now() WHERE id = $1`,
      [active.operatorId],
    );
    const res = await call('POST', `${BASE}/auth/login`, {
      body: { email: active.email, password: active.password },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('account_deactivated');
  });

  it('enforces the password policy on change and needs the current password', async () => {
    const op = await provisionWebOperator(api);
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.temporaryPassword },
    });
    const token = login.json<{ sessionToken: string }>().sessionToken;
    const change = (currentPassword: string, newPassword: string) =>
      call('POST', `${BASE}/auth/password/change`, {
        headers: opHeaders(token),
        body: { currentPassword, newPassword },
      });
    expect(
      (await change('wrong-current-password', 'A-Long-Unusual-Passphrase-77')).statusCode,
    ).toBe(400);
    expect((await change(op.temporaryPassword, 'short')).statusCode).toBe(400);
    expect((await change(op.temporaryPassword, 'password123')).statusCode).toBe(400);
    expect((await change(op.temporaryPassword, op.temporaryPassword)).statusCode).toBe(400);
    expect((await change(op.temporaryPassword, 'A-Long-Unusual-Passphrase-77')).statusCode).toBe(
      204,
    );
  });

  it('a password change ends every session', async () => {
    const op = await newActive();
    const second = await signIn(api, op, nextIp());
    expect((await call('GET', INV, { headers: opHeaders(second) })).statusCode).toBe(200);
    api.clock.advanceSeconds(31);
    const change = await call('POST', `${BASE}/auth/password/change`, {
      headers: opHeaders(second),
      body: {
        currentPassword: op.password,
        newPassword: 'Another-Long-Unusual-Phrase-88',
        code: totpNow(op.totpSecret, api.clock.now()),
      },
    });
    expect(change.statusCode, change.body).toBe(204);
    for (const token of [op.token, second]) {
      expect((await call('GET', INV, { headers: opHeaders(token) })).statusCode).toBe(401);
    }
  });

  it('changing the password needs the current password AND a current authenticator code (D-072)', async () => {
    const op = await newActive();
    const change = (body: Record<string, unknown>) =>
      call('POST', `${BASE}/auth/password/change`, { headers: opHeaders(op.token), body });
    const next = 'Yet-Another-Long-Unusual-Phrase-55';
    // no code at all
    const none = await change({ currentPassword: op.password, newPassword: next });
    expect(none.statusCode).toBe(400);
    // the right password with a wrong code
    const wrong = await change({ currentPassword: op.password, newPassword: next, code: '000000' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json<{ code: string }>().code).toBe('invalid_code');
    // a right code with the wrong current password
    api.clock.advanceSeconds(31);
    const code = totpNow(op.totpSecret, api.clock.now());
    expect(
      (await change({ currentPassword: 'not-the-password-1', newPassword: next, code })).statusCode,
    ).toBe(400);
    // the session that typed it wrong is still signed in (D-078)
    expect((await call('GET', `${BASE}/me`, { headers: opHeaders(op.token) })).statusCode).toBe(
      200,
    );
    // nothing changed: the old password still signs in
    expect(
      (
        await call('POST', `${BASE}/auth/login`, {
          body: { email: op.email, password: op.password },
        })
      ).statusCode,
    ).toBe(200);
    // both right: changed, and the code cannot be used again (replay)
    const ok = await change({ currentPassword: op.password, newPassword: next, code });
    expect(ok.statusCode, ok.body).toBe(204);
    const again = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: next },
    });
    const pending = again.json<{ sessionToken: string; status: string }>();
    expect(pending.status).toBe('mfa_required');
    const replay = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(pending.sessionToken),
      body: { code },
    });
    expect(replay.statusCode).toBe(400);
  });

  it('rejects a wrong confirmation code and leaves MFA off; enrolment cannot be skipped', async () => {
    const op = await provisionWebOperator(api);
    const l1 = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.temporaryPassword },
    });
    await call('POST', `${BASE}/auth/password/change`, {
      headers: opHeaders(l1.json<{ sessionToken: string }>().sessionToken),
      body: { currentPassword: op.temporaryPassword, newPassword: 'Some-Long-Unusual-Phrase-99' },
    });
    const l2 = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: 'Some-Long-Unusual-Phrase-99' },
    });
    const token = l2.json<{ status: string; sessionToken: string }>();
    expect(token.status).toBe('mfa_enrolment_required');
    const h = opHeaders(token.sessionToken);
    expect(
      (
        await call('POST', `${BASE}/auth/mfa/enrol/confirm`, {
          headers: h,
          body: { code: '123456' },
        })
      ).statusCode,
    ).toBe(409);
    await call('POST', `${BASE}/auth/mfa/enrol`, { headers: h });
    const bad = await call('POST', `${BASE}/auth/mfa/enrol/confirm`, {
      headers: h,
      body: { code: '000000' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ code: string }>().code).toBe('invalid_code');
    const [row] = await ownerQuery<{ totp_enrolled_at: Date | null }>(
      'SELECT totp_enrolled_at FROM operator_credential WHERE operator_id = $1',
      [op.operatorId],
    );
    expect(row?.totp_enrolled_at).toBeNull();
    expect((await call('GET', INV, { headers: h })).statusCode).toBe(401);
    expect(
      (await call('POST', `${BASE}/auth/mfa/verify`, { headers: h, body: { code: '123456' } }))
        .statusCode,
    ).toBe(401);
  });
});

describe('MFA at sign-in', () => {
  it('accepts a code from the authenticator once and refuses its replay', async () => {
    const op = await newActive();
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.password },
    });
    const pending = login.json<{ status: string; sessionToken: string }>();
    expect(pending.status).toBe('mfa_required');
    api.clock.advanceSeconds(31);
    const code = totpNow(op.totpSecret, api.clock.now());
    const ok = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(pending.sessionToken),
      body: { code },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ status: string }>().status).toBe('active');
    const again = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.password },
    });
    const replay = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(again.json<{ sessionToken: string }>().sessionToken),
      body: { code },
    });
    expect(replay.statusCode).toBe(400);
  });

  it('refuses an invalid code, and ends the pending session after five', async () => {
    const op = await newActive();
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.password },
    });
    const token = login.json<{ sessionToken: string }>().sessionToken;
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push(
        (
          await call('POST', `${BASE}/auth/mfa/verify`, {
            headers: opHeaders(token),
            body: { code: '000000' },
          })
        ).statusCode,
      );
    }
    expect(codes.slice(0, 4)).toEqual([400, 400, 400, 400]);
    expect(codes.slice(4)).toEqual([401, 401]);
    api.clock.advanceSeconds(31);
    const right = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(token),
      body: { code: totpNow(op.totpSecret, api.clock.now()) },
    });
    expect(right.statusCode).toBe(401);
  });

  it('a recovery code works once and forces a NEW authenticator to be enrolled', async () => {
    const op = await newActive();
    const login = () =>
      call('POST', `${BASE}/auth/login`, { body: { email: op.email, password: op.password } });
    const first = op.recoveryCodes[0] ?? '';
    const pending = (await login()).json<{ status: string; sessionToken: string }>();
    expect(pending.status).toBe('mfa_required');
    const used = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(pending.sessionToken),
      body: { recoveryCode: first.toUpperCase() },
    });
    expect(used.statusCode, used.body).toBe(200);
    const reenrol = used.json<{ status: string; sessionToken: string }>();
    // not active: the dashboard stays closed until a new authenticator is confirmed
    expect(reenrol.status).toBe('mfa_enrolment_required');
    expect((await call('GET', INV, { headers: opHeaders(reenrol.sessionToken) })).statusCode).toBe(
      401,
    );
    // the old authenticator and every remaining recovery code were discarded
    const [row] = await ownerQuery<{
      totp_enrolled_at: Date | null;
      totp_secret_enc: string | null;
      n: number;
    }>(
      'SELECT totp_enrolled_at, totp_secret_enc, cardinality(recovery_code_hashes) n FROM operator_credential WHERE operator_id = $1',
      [op.operatorId],
    );
    expect(row).toEqual({ totp_enrolled_at: null, totp_secret_enc: null, n: 0 });
    const audit = await ownerQuery<{ metadata: { method: string; reenrolmentRequired: boolean } }>(
      `SELECT metadata FROM operator_audit WHERE operator_id = $1 AND action = 'operator.mfa_verified' AND metadata->>'method' = 'recovery'`,
      [op.operatorId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata.reenrolmentRequired).toBe(true);
    // the recovery code cannot be used again, and the next sign-in goes to enrolment, not to a code prompt
    const next = (await login()).json<{ status: string; sessionToken: string }>();
    expect(next.status).toBe('mfa_enrolment_required');
    expect(
      (
        await call('POST', `${BASE}/auth/mfa/verify`, {
          headers: opHeaders(next.sessionToken),
          body: { recoveryCode: first },
        })
      ).statusCode,
    ).toBe(401);
    // enrol a new authenticator: a different secret, a new active session and a NEW set of recovery codes
    const start2 = await call('POST', `${BASE}/auth/mfa/enrol`, {
      headers: opHeaders(reenrol.sessionToken),
    });
    const { secret } = start2.json<{ secret: string }>();
    expect(secret).not.toBe(op.totpSecret);
    api.clock.advanceSeconds(31);
    const done = await call('POST', `${BASE}/auth/mfa/enrol/confirm`, {
      headers: opHeaders(reenrol.sessionToken),
      body: { code: totpNow(secret, api.clock.now()) },
    });
    expect(done.statusCode, done.body).toBe(200);
    const fresh = done.json<{ sessionToken: string; recoveryCodes: string[] }>();
    expect(fresh.recoveryCodes).toHaveLength(10);
    for (const old of op.recoveryCodes) expect(fresh.recoveryCodes).not.toContain(old);
    expect((await call('GET', INV, { headers: opHeaders(fresh.sessionToken) })).statusCode).toBe(
      200,
    );
    // an old recovery code no longer works
    const again = (await login()).json<{ status: string; sessionToken: string }>();
    expect(again.status).toBe('mfa_required');
    expect(
      (
        await call('POST', `${BASE}/auth/mfa/verify`, {
          headers: opHeaders(again.sessionToken),
          body: { recoveryCode: op.recoveryCodes[1] },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('a recovery code can also authorise a password change; it is consumed and MFA stays on', async () => {
    const op = await newActive();
    const code = op.recoveryCodes[2] ?? '';
    const res = await call('POST', `${BASE}/auth/password/change`, {
      headers: opHeaders(op.token),
      body: {
        currentPassword: op.password,
        newPassword: 'Recovery-Path-Unusual-Phrase-31',
        recoveryCode: code,
      },
    });
    expect(res.statusCode, res.body).toBe(204);
    const [row] = await ownerQuery<{ totp_enrolled_at: Date | null; n: number }>(
      'SELECT totp_enrolled_at, cardinality(recovery_code_hashes) n FROM operator_credential WHERE operator_id = $1',
      [op.operatorId],
    );
    expect(row?.totp_enrolled_at).toBeTruthy();
    expect(row?.n).toBe(9);
  });

  it('keeps working after the encryption key is rotated: the previous key decrypts, the secret is re-encrypted', async () => {
    const op = await newActive();
    const oldKey = api.config.auth.operator.mfaKey;
    expect(oldKey).toBeDefined();
    const newKey = testMfaKey();
    const rotated = await startApi({
      db: api.db,
      clock: api.clock, // the same fake clock, so authenticator steps line up with the stored replay guard
      env: {
        OPERATOR_MFA_KEY: newKey,
        OPERATOR_MFA_KEY_PREVIOUS: (oldKey as Buffer).toString('base64'),
      },
    });
    try {
      const [before] = await ownerQuery<{ totp_secret_enc: string }>(
        'SELECT totp_secret_enc FROM operator_credential WHERE operator_id = $1',
        [op.operatorId],
      );
      const login = await rotated.call('POST', `${BASE}/auth/login`, {
        body: { email: op.email, password: op.password },
        ip: '10.55.0.1',
      });
      api.clock.advanceSeconds(31);
      const verify = await rotated.call('POST', `${BASE}/auth/mfa/verify`, {
        headers: opHeaders(login.json<{ sessionToken: string }>().sessionToken),
        body: { code: totpNow(op.totpSecret, api.clock.now()) },
        ip: '10.55.0.1',
      });
      expect(verify.statusCode, verify.body).toBe(200);
      const [after] = await ownerQuery<{ totp_secret_enc: string }>(
        'SELECT totp_secret_enc FROM operator_credential WHERE operator_id = $1',
        [op.operatorId],
      );
      expect(after?.totp_secret_enc).not.toBe(before?.totp_secret_enc); // re-encrypted under the new key
    } finally {
      await rotated.close();
    }
    // with only the new key (the previous one removed) the re-encrypted secret still works
    const only = await startApi({
      db: api.db,
      clock: api.clock,
      env: { OPERATOR_MFA_KEY: newKey },
    });
    try {
      const login = await only.call('POST', `${BASE}/auth/login`, {
        body: { email: op.email, password: op.password },
        ip: '10.55.0.2',
      });
      api.clock.advanceSeconds(120);
      const verify = await only.call('POST', `${BASE}/auth/mfa/verify`, {
        headers: opHeaders(login.json<{ sessionToken: string }>().sessionToken),
        body: { code: totpNow(op.totpSecret, api.clock.now()) },
        ip: '10.55.0.2',
      });
      expect(verify.statusCode, verify.body).toBe(200);
    } finally {
      await only.close();
    }
  });

  it('wants exactly one of code and recoveryCode', async () => {
    const op = await newActive();
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.password },
    });
    const h = opHeaders(login.json<{ sessionToken: string }>().sessionToken);
    expect(
      (await call('POST', `${BASE}/auth/mfa/verify`, { headers: h, body: {} })).statusCode,
    ).toBe(400);
    expect(
      (
        await call('POST', `${BASE}/auth/mfa/verify`, {
          headers: h,
          body: { code: '123456', recoveryCode: 'abcd-abcd-abcd' },
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe('no-store, concurrency and key validation', () => {
  it('marks every operator response no-store, including refusals from the guard and the limiter', async () => {
    const op = await newActive();
    const cases = [
      await call('GET', INV), // 401 from the guard
      await call('POST', `${BASE}/auth/login`, {
        body: { email: 'x@ops.example.test', password: 'wrong-password-1' },
      }), // 401
      await call('POST', `${BASE}/auth/login`, { body: {} }), // 400
      await call('GET', INV, { headers: opHeaders(op.token) }), // 200
      await call('GET', `${INV}/${randomUUID()}`, { headers: opHeaders(op.token) }), // 404
    ];
    for (const res of cases)
      expect(res.headers['cache-control'], String(res.statusCode)).toBe('no-store');
    // business routes are not affected
    expect((await call('GET', '/health')).headers['cache-control']).not.toBe('no-store');
  });

  it('two simultaneous sign-ins with the same authenticator code: exactly one succeeds', async () => {
    const op = await newActive();
    const logins = await Promise.all(
      [0, 1].map(() =>
        call('POST', `${BASE}/auth/login`, { body: { email: op.email, password: op.password } }),
      ),
    );
    api.clock.advanceSeconds(31);
    const code = totpNow(op.totpSecret, api.clock.now());
    const results = await Promise.all(
      logins.map((l) =>
        call('POST', `${BASE}/auth/mfa/verify`, {
          headers: opHeaders(l.json<{ sessionToken: string }>().sessionToken),
          body: { code },
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  });

  it('refuses an encryption key that is malformed or obviously not random, without echoing it', () => {
    const base = { APP_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost:5432/x_test' };
    for (const bad of [
      'short',
      Buffer.alloc(32).toString('base64'),
      Buffer.alloc(16, 7).toString('base64'),
    ]) {
      let message = '';
      try {
        parseConfig({ ...base, OPERATOR_MFA_KEY: bad });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, bad).toMatch(/OPERATOR_MFA_KEY/);
      expect(message).not.toContain(bad);
    }
    expect(() => parseConfig({ ...base, OPERATOR_MFA_KEY: testMfaKey() })).not.toThrow();
    expect(() => parseConfig({ ...base, OPERATOR_MFA_KEY_PREVIOUS: testMfaKey() })).toThrow(
      /needs OPERATOR_MFA_KEY/,
    );
  });
});

describe('sessions', () => {
  it('logout ends the session; revoke-all ends the others', async () => {
    const op = await newActive();
    const second = await signIn(api, op, nextIp());
    const third = await signIn(api, op, nextIp());
    expect(
      (await call('POST', `${BASE}/auth/logout`, { headers: opHeaders(second) })).statusCode,
    ).toBe(204);
    expect((await call('GET', INV, { headers: opHeaders(second) })).statusCode).toBe(401);
    expect((await call('GET', INV, { headers: opHeaders(third) })).statusCode).toBe(200);
    expect(
      (await call('POST', `${BASE}/auth/sessions/revoke-all`, { headers: opHeaders(third) }))
        .statusCode,
    ).toBe(204);
    for (const t of [op.token, third]) {
      expect((await call('GET', INV, { headers: opHeaders(t) })).statusCode).toBe(401);
    }
  });

  it('expires after idling, but activity keeps it alive up to the hard limit', async () => {
    const op = await newActive();
    const token = await signIn(api, op, nextIp());
    for (let i = 0; i < 3; i++) {
      api.clock.advance(10 * 60_000);
      expect((await call('GET', INV, { headers: opHeaders(token) })).statusCode).toBe(200);
    }
    api.clock.advance(16 * 60_000);
    expect((await call('GET', INV, { headers: opHeaders(token) })).statusCode).toBe(401);
    const busy = await signIn(api, op, nextIp());
    for (let i = 0; i < 9; i++) {
      api.clock.advance(14 * 60_000);
      expect((await call('GET', INV, { headers: opHeaders(busy) })).statusCode, `early ${i}`).toBe(
        200,
      );
    }
    // keep it busy past eight hours in total
    let last = 200;
    for (let i = 0; i < 40 && last === 200; i++) {
      api.clock.advance(14 * 60_000);
      last = (await call('GET', INV, { headers: opHeaders(busy) })).statusCode;
    }
    expect(last).toBe(401);
    expect(api.clock.now().getTime()).toBeGreaterThan(0);
  });

  it('a pending sign-in expires after five minutes', async () => {
    const op = await newActive();
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: op.email, password: op.password },
    });
    api.clock.advance(6 * 60_000);
    const res = await call('POST', `${BASE}/auth/mfa/verify`, {
      headers: opHeaders(login.json<{ sessionToken: string }>().sessionToken),
      body: { code: '123456' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('an operator disabled after signing in loses the session at once', async () => {
    const op = await newActive();
    expect((await call('GET', INV, { headers: opHeaders(op.token) })).statusCode).toBe(200);
    await ownerQuery(
      `UPDATE operator_account SET status = 'disabled', disabled_at = now() WHERE id = $1`,
      [op.operatorId],
    );
    expect((await call('GET', INV, { headers: opHeaders(op.token) })).statusCode).toBe(401);
    expect((await create(op, uniqueEmail('x'))).statusCode).toBe(401);
  });
});

describe('who may use the operator API', () => {
  it('refuses a business Owner, Manager and Attendant (401) on every operator route, and nothing is created', async () => {
    const owner = await api.register();
    const manager = await api.addStaff(owner.owner.accessToken, 'manager');
    const attendant = await api.addStaff(owner.owner.accessToken, 'attendant');
    const id = randomUUID();
    const email = uniqueEmail('biz');
    for (const token of [owner.owner.accessToken, manager.accessToken, attendant.accessToken]) {
      const h = { token };
      expect((await call('GET', `${BASE}/me`, h)).statusCode).toBe(401);
      expect((await call('GET', INV, h)).statusCode).toBe(401);
      expect((await call('GET', `${INV}/${id}`, h)).statusCode).toBe(401);
      expect((await call('POST', INV, { ...h, body: { email } })).statusCode).toBe(401);
      expect((await call('POST', `${INV}/${id}/revoke`, h)).statusCode).toBe(401);
      expect((await call('POST', `${BASE}/auth/logout`, h)).statusCode).toBe(401);
      expect((await call('POST', `${BASE}/auth/sessions/revoke-all`, h)).statusCode).toBe(401);
    }
    expect(
      await ownerQuery('SELECT 1 FROM registration_invite WHERE bound_email = $1', [email]),
    ).toHaveLength(0);
  });

  it('refuses no credentials and malformed ones; an operator token does not open business routes', async () => {
    expect((await call('GET', INV)).statusCode).toBe(401);
    expect((await call('GET', INV, { headers: { authorization: 'Basic abc' } })).statusCode).toBe(
      401,
    );
    expect((await call('GET', INV, { token: 'not-a-token' })).statusCode).toBe(401);
    const op = await newActive();
    for (const url of ['/me', '/staff', '/products']) {
      expect((await call('GET', url, { token: op.token })).statusCode).toBe(401);
    }
  });
});

describe('registration invitations through the dashboard', () => {
  it('runs the whole journey: create, register, log in, USED, reuse and wrong email refused', async () => {
    const op = await newActive();
    const email = uniqueEmail('journey');
    const res = await create(op, email);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const invite = res.json<Invite>();
    const code = invite.code ?? '';
    expect(code).toMatch(/^reg\.[A-Za-z0-9_-]{43}$/);
    expect(invite).toMatchObject({ email, status: 'UNUSED', issuedBy: op.handle });
    expect(Date.parse(invite.expiresAt) - Date.parse(invite.createdAt)).toBe(14 * 86_400_000);

    const [row] = await ownerQuery<{ token_hash: string }>(
      'SELECT token_hash FROM registration_invite WHERE id = $1',
      [invite.id],
    );
    expect(row?.token_hash).toBe(createHash('sha256').update(code).digest('hex'));
    const audit = await ownerQuery<{
      operator_id: string;
      signature: string | null;
      outcome: string;
    }>(
      `SELECT operator_id, signature, outcome FROM operator_audit WHERE action = 'operator.registration_invite_created' AND metadata->>'registrationInviteId' = $1`,
      [invite.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      operator_id: op.operatorId,
      outcome: 'success',
      signature: null,
    });
    expect(JSON.stringify(audit)).not.toContain(code);
    const listed = await call('GET', INV, { headers: opHeaders(op.token) });
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.body).not.toMatch(/reg\.|token_hash|"code"/);
    const detail = await call('GET', `${INV}/${invite.id}`, { headers: opHeaders(op.token) });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toMatch(/reg\.|token_hash|"code"/);

    expect((await register(uniqueEmail('intruder'), code)).statusCode).toBe(400);
    const ok = await register(email, code);
    expect(ok.statusCode, ok.body).toBe(201);
    const owners = await ownerQuery<{ n: string }>(
      `SELECT count(*) n FROM app_user WHERE business_id = $1 AND role = 'owner'`,
      [ok.json<{ business: { id: string } }>().business.id],
    );
    expect(Number(owners[0]?.n)).toBe(1);
    expect((await api.login(email)).statusCode).toBe(200);
    const after = await call('GET', `${INV}/${invite.id}`, { headers: opHeaders(op.token) });
    expect(after.json<Invite>().status).toBe('USED');
    expect((await register(email, code)).statusCode).toBe(410);
    expect(
      (await call('POST', `${INV}/${invite.id}/revoke`, { headers: opHeaders(op.token) }))
        .statusCode,
    ).toBe(409);
  });

  it('enforces 1 to 90 days, validates the email, rejects unknown fields', async () => {
    const op = await newActive();
    for (const days of [0, 91, -1, 1.5]) {
      expect((await create(op, uniqueEmail('d'), days)).statusCode, String(days)).toBe(400);
    }
    for (const days of [1, 90]) {
      const inv = (await create(op, uniqueEmail('d'), days)).json<Invite>();
      expect(Date.parse(inv.expiresAt) - Date.parse(inv.createdAt)).toBe(days * 86_400_000);
    }
    expect((await create(op, 'not-an-email')).statusCode).toBe(400);
    const extra = await call('POST', INV, {
      headers: opHeaders(op.token),
      body: { email: uniqueEmail('x'), role: 'owner' },
    });
    expect(extra.statusCode).toBe(400);
  });

  it('normalises the email and binds the invitation to it', async () => {
    const op = await newActive();
    const e = uniqueEmail('Case');
    const res = await call('POST', INV, {
      headers: opHeaders(op.token),
      body: { email: `  ${e.toUpperCase()} ` },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json<Invite>().email).toBe(e.toLowerCase());
    expect((await register(e.toLowerCase(), res.json<Invite>().code ?? '')).statusCode).toBe(201);
  });

  it('revokes an unused invitation; it cannot be redeemed; audit written; repeat is 409; unknown is 404', async () => {
    const op = await newActive();
    const email = uniqueEmail('rev');
    const inv = (await create(op, email)).json<Invite>();
    const res = await call('POST', `${INV}/${inv.id}/revoke`, { headers: opHeaders(op.token) });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<Invite>().status).toBe('REVOKED');
    expect((await register(email, inv.code ?? '')).statusCode).toBe(400);
    const audit = await ownerQuery(
      `SELECT 1 FROM operator_audit WHERE action = 'operator.registration_invite_revoked' AND operator_id = $1 AND metadata->>'registrationInviteId' = $2`,
      [op.operatorId, inv.id],
    );
    expect(audit).toHaveLength(1);
    expect(
      (await call('POST', `${INV}/${inv.id}/revoke`, { headers: opHeaders(op.token) })).statusCode,
    ).toBe(409);
    expect(
      (await call('POST', `${INV}/${randomUUID()}/revoke`, { headers: opHeaders(op.token) }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call('POST', `${INV}/nope/revoke`, { headers: opHeaders(op.token) })).statusCode,
    ).toBe(400);
  });

  it('a revoked invitation can never be un-revoked or have its revocation moved, by anyone (migration 0013 trigger)', async () => {
    const op = await newActive();
    const inv = (await create(op, uniqueEmail('stay-revoked'))).json<Invite>();
    expect(
      (await call('POST', `${INV}/${inv.id}/revoke`, { headers: opHeaders(op.token) })).statusCode,
    ).toBe(200);
    const read = () =>
      ownerQuery<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM registration_invite WHERE id = $1',
        [inv.id],
      );
    const before = (await read())[0]?.revoked_at;
    expect(before).toBeTruthy();

    const attempts = [
      'UPDATE registration_invite SET revoked_at = NULL WHERE id = $1',
      "UPDATE registration_invite SET revoked_at = revoked_at + interval '1 day' WHERE id = $1",
    ];
    // the application role (the one the API runs as) and the schema owner are both refused by the database
    const app = await api.db.appClient();
    const owner = await api.db.ownerClient();
    try {
      for (const sql of attempts) {
        await expect(app.query(sql, [inv.id]), `app role: ${sql}`).rejects.toMatchObject({
          code: 'AF002',
        });
        await expect(owner.query(sql, [inv.id]), `owner: ${sql}`).rejects.toMatchObject({
          code: 'AF002',
        });
      }
    } finally {
      await app.end();
      await owner.end();
    }
    // nothing changed, and the code still cannot be redeemed
    expect((await read())[0]?.revoked_at).toEqual(before);
    expect((await register(inv.email, inv.code ?? '')).statusCode).toBe(400);
    // an open invitation can still be revoked normally (the guard only protects a revoked one)
    const open = (await create(op, uniqueEmail('still-revocable'))).json<Invite>();
    expect(
      (await call('POST', `${INV}/${open.id}/revoke`, { headers: opHeaders(op.token) })).statusCode,
    ).toBe(200);
  });

  it('lists with pagination, newest first, including codes issued by the command line', async () => {
    const op = await newActive();
    for (let i = 0; i < 3; i++) await create(op, uniqueEmail('page'));
    const cliEmail = uniqueEmail('cli');
    const cliCode = await api.registrationCode({ email: cliEmail });
    const first = (
      await call('GET', `${INV}?page=1&pageSize=2`, { headers: opHeaders(op.token) })
    ).json<{ items: Invite[]; total: number }>();
    expect(first.items).toHaveLength(2);
    expect(first.total).toBeGreaterThanOrEqual(4);
    const all = (await call('GET', `${INV}?pageSize=100`, { headers: opHeaders(op.token) })).json<{
      items: Invite[];
    }>().items;
    expect(all.some((i) => i.email === cliEmail && i.status === 'UNUSED')).toBe(true);
    expect(
      (await call('GET', `${INV}?pageSize=1000`, { headers: opHeaders(op.token) })).statusCode,
    ).toBe(400);
    expect((await register(cliEmail, cliCode)).statusCode).toBe(201);
  });

  it('an expired invitation shows EXPIRED, cannot be redeemed or revoked', async () => {
    const op = await newActive();
    const email = uniqueEmail('exp');
    const inv = (await create(op, email, 1)).json<Invite>();
    api.clock.advanceDays(2);
    const token = await signIn(api, op, nextIp());
    expect((await register(email, inv.code ?? '')).statusCode).toBe(410);
    expect(
      (await call('GET', `${INV}/${inv.id}`, { headers: opHeaders(token) })).json<Invite>().status,
    ).toBe('EXPIRED');
    expect(
      (await call('POST', `${INV}/${inv.id}/revoke`, { headers: opHeaders(token) })).statusCode,
    ).toBe(409);
  });
});

describe('audit and failure handling', () => {
  it('records sign-in, enrolment and logout events without any secret', async () => {
    const op = await newActive();
    await signIn(api, op, nextIp());
    await call('POST', `${BASE}/auth/logout`, { headers: opHeaders(op.token) });
    const rows = await ownerQuery<{ action: string; metadata: unknown }>(
      'SELECT action, metadata FROM operator_audit WHERE operator_id = $1',
      [op.operatorId],
    );
    const actions = rows.map((r) => r.action);
    for (const a of [
      'operator.credentials_set',
      'operator.session_login',
      'operator.password_changed',
      'operator.mfa_enrolled',
      'operator.mfa_verified',
      'operator.session_logout',
    ]) {
      expect(actions, a).toContain(a);
    }
    const text = JSON.stringify(rows);
    for (const secret of [
      op.password,
      op.temporaryPassword,
      op.totpSecret,
      op.token,
      ...op.recoveryCodes,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('rolls back the invitation when its audit row cannot be written', async () => {
    const op = await newActive();
    const c = await api.db.ownerClient();
    try {
      await c.query(
        `CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store down'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_fail_audit BEFORE INSERT ON operator_audit FOR EACH ROW WHEN (NEW.action LIKE 'operator.registration_invite%') EXECUTE FUNCTION test_fail_audit()`,
      );
      try {
        const email = uniqueEmail('rollback');
        const res = await create(op, email);
        expect(res.statusCode).toBeGreaterThanOrEqual(500);
        expect(res.body).not.toContain('reg.');
        expect(
          (await c.query('SELECT 1 FROM registration_invite WHERE bound_email = $1', [email]))
            .rowCount,
        ).toBe(0);
      } finally {
        await c.query('DROP TRIGGER IF EXISTS test_fail_audit ON operator_audit');
        await c.query('DROP FUNCTION IF EXISTS test_fail_audit()');
      }
      expect((await create(op, uniqueEmail('after'))).statusCode).toBe(201);
    } finally {
      await c.end();
    }
  });

  it('does not open a session when the sign-in audit row cannot be written', async () => {
    const op = await provisionWebOperator(api);
    const c = await api.db.ownerClient();
    try {
      await c.query(
        `CREATE OR REPLACE FUNCTION test_fail_login_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store down'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_fail_login_audit BEFORE INSERT ON operator_audit FOR EACH ROW WHEN (NEW.action = 'operator.session_login') EXECUTE FUNCTION test_fail_login_audit()`,
      );
      try {
        const res = await call('POST', `${BASE}/auth/login`, {
          body: { email: op.email, password: op.temporaryPassword },
        });
        expect(res.statusCode).toBeGreaterThanOrEqual(500);
        expect(res.body).not.toContain('ops.');
        expect(
          (await c.query('SELECT 1 FROM operator_session WHERE operator_id = $1', [op.operatorId]))
            .rowCount,
        ).toBe(0);
      } finally {
        await c.query('DROP TRIGGER IF EXISTS test_fail_login_audit ON operator_audit');
        await c.query('DROP FUNCTION IF EXISTS test_fail_login_audit()');
      }
    } finally {
      await c.end();
    }
  });

  it('the database refuses an invitation or a revocation that has no audit row', async () => {
    const op = await newActive();
    const c = await api.db.ownerClient();
    try {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO registration_invite (token_hash, note, bound_email, created_by_operator, created_by_operator_id, created_at, expires_at)
         VALUES (repeat('c', 64), 'x', 'orphan@example.test', 'x', $1, now(), now() + interval '1 day')`,
        [op.operatorId],
      );
      await expect(c.query('COMMIT')).rejects.toMatchObject({ code: 'AF002' });
      const inv = (await create(op, uniqueEmail('orphan2'))).json<Invite>();
      await c.query('BEGIN');
      await c.query('UPDATE registration_invite SET revoked_at = now() WHERE id = $1', [inv.id]);
      await expect(c.query('COMMIT')).rejects.toMatchObject({ code: 'AF002' });
    } finally {
      await c.end();
    }
  });
});

describe('the application role can do only what the operator API needs', () => {
  it('cannot create or delete credentials, read the audit, forge rows or change accounts', async () => {
    const op = await newActive();
    const app = await api.db.appClient();
    try {
      await expect(
        app.query(
          `INSERT INTO operator_credential (operator_id, email, password_hash, password_changed_at, created_at, updated_at) VALUES ($1, 'x@example.test', '$argon2id$x', now(), now(), now())`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('DELETE FROM operator_credential')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`UPDATE operator_credential SET email = 'x@example.test'`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('DELETE FROM operator_session')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('SELECT * FROM operator_audit')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`UPDATE operator_account SET status = 'disabled'`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('SELECT * FROM operator_request')).rejects.toMatchObject({
        code: '42501',
      });
      const base = `INSERT INTO operator_audit (created_at, operator, action, reason, outcome, operator_id`;
      await expect(
        app.query(
          `${base}, signed_payload, signature) VALUES (now(), 'x', 'operator.registration_invite_created', 'forged', 'success', $1, 'p', 's')`,
          [op.operatorId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(
          `${base}) VALUES (now(), 'x', 'operator.owner_recovery_approved', 'forged', 'success', $1)`,
          [op.operatorId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(
          `${base}) VALUES (now(), 'x', 'operator.session_login', 'forged', 'success', $1)`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });
});

describe('throttling and configuration', () => {
  it('slows down repeated wrong passwords for one account and address (429), without locking other addresses', async () => {
    const op = await provisionWebOperator(api);
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      codes.push(
        (
          await api.call('POST', `${BASE}/auth/login`, {
            ip: '10.99.0.1',
            body: { email: op.email, password: `wrong-password-${i}` },
          })
        ).statusCode,
      );
    }
    expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(codes.slice(5)).toEqual([429, 429]);
    const other = await api.call('POST', `${BASE}/auth/login`, {
      ip: '10.99.0.2',
      body: { email: op.email, password: op.temporaryPassword },
    });
    expect(other.statusCode).toBe(200);
  });

  it('limits one address across accounts', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '4' } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) {
        codes.push(
          (
            await limited.call('POST', `${BASE}/auth/login`, {
              ip: '10.98.0.1',
              body: { email: `u${i}@ops.example.test`, password: 'whatever-password' },
            })
          ).statusCode,
        );
      }
      expect(codes.slice(0, 4)).toEqual([401, 401, 401, 401]);
      expect(codes.at(-1)).toBe(429);
    } finally {
      await limited.close();
    }
  });

  it('answers 503 when the authenticator encryption key is not configured', async () => {
    const bare = await startApi({ env: { OPERATOR_MFA_KEY: '' } });
    try {
      const res = await bare.call('POST', `${BASE}/auth/login`, {
        body: { email: 'a@ops.example.test', password: 'whatever-password' },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await bare.close();
    }
  });
});

describe('the command line: credentials, reset, disable (signed, unchanged identity model)', () => {
  it('refuses an email already used by another operator, and an unknown target', async () => {
    const a = await provisionWebOperator(api);
    const b = newOperator(`web.other${Date.now().toString(36)}`);
    const c = await api.db.ownerClient();
    try {
      await insertOperator(c, b, api.clock.now());
      const passwords = new PasswordService(api.config);
      const ctx = {
        client: c,
        origin: 'test-host',
        now: () => api.clock.now(),
        key: b.key,
        hashPassword: (p: string) => passwords.hash(p),
      };
      await expect(
        setOperatorCredentials(ctx, { handle: b.handle, email: a.email, reason: 'dup' }),
      ).rejects.toThrow(/already uses that email/);
      await expect(
        setOperatorCredentials(ctx, { handle: 'nobody.ops', email: uniqueEmail('n'), reason: 'x' }),
      ).rejects.toThrow(/only for your own first sign-in/);
    } finally {
      await c.end();
    }
  });

  it('disabling an operator by the command ends their dashboard sessions', async () => {
    const victim = await newActive();
    const other = await provisionWebOperator(api);
    const c = await api.db.ownerClient();
    try {
      await disableOperator(
        { client: c, origin: 'test-host', now: () => api.clock.now(), key: other.key.key },
        { handle: victim.handle, reason: 'lost laptop' },
      );
    } finally {
      await c.end();
    }
    expect((await call('GET', INV, { headers: opHeaders(victim.token) })).statusCode).toBe(401);
    const login = await call('POST', `${BASE}/auth/login`, {
      body: { email: victim.email, password: victim.password },
    });
    expect(login.statusCode).toBe(403);
  });
});
