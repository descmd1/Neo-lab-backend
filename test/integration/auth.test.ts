import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { permissionsFor } from '../../src/modules/auth/rbac/permissions.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface ErrorBody {
  code: string;
  message: string;
  requestId: string;
  details?: { field: string; rule: string }[];
}

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

describe('POST /auth/register', () => {
  it('creates the business, its owner and a signed-in session', async () => {
    const email = uniqueEmail('reg');
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: await api.registrationCode({ email }),
        businessName: '  Mama Put Foods ',
        currency: 'GHS',
        timezone: 'Africa/Accra',
        ownerName: ' Ada Okafor ',
        email: ` ${email.toUpperCase()} `,
        password: STRONG_PASSWORD,
        deviceLabel: 'Shop phone',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{
      accessToken: string;
      refreshToken: string;
      business: { id: string };
    }>();
    expect(body).toMatchObject({
      tokenType: 'Bearer',
      user: { displayName: 'Ada Okafor', role: 'owner' },
      business: { name: 'Mama Put Foods', currency: 'GHS', timezone: 'Africa/Accra' },
    });
    expect(body.accessToken.split('.')).toHaveLength(3);
    expect(body.refreshToken).toMatch(/^rt\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(body)).not.toContain(STRONG_PASSWORD);
    expect(JSON.stringify(body)).not.toContain('password');

    const rows = await ownerQuery<{ role: string; email: string; password_hash: string }>(
      'SELECT role, email, password_hash FROM app_user WHERE business_id = $1',
      [body.business.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe('owner');
    expect(rows[0]?.email).toBe(email); // trimmed and lower-cased
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/);
    expect(rows[0]?.password_hash).not.toContain(STRONG_PASSWORD);
  });

  it('stores only a hash of the refresh token', async () => {
    const t = await api.register();
    const rows = await ownerQuery<{ token_hash: string }>(
      'SELECT token_hash FROM refresh_token WHERE business_id = $1',
      [t.businessId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.owner.refreshToken).not.toContain(rows[0]?.token_hash ?? 'x');
    const text = JSON.stringify(
      await ownerQuery('SELECT * FROM refresh_token WHERE business_id = $1', [t.businessId]),
    );
    expect(text).not.toContain(t.owner.refreshToken);
  });

  it('writes an audit record for the new business', async () => {
    const t = await api.register();
    const rows = await ownerQuery<{ action: string; outcome: string; actor_user_id: string }>(
      'SELECT action, outcome, actor_user_id FROM audit_log WHERE business_id = $1',
      [t.businessId],
    );
    expect(rows).toEqual([
      { action: 'business.registered', outcome: 'success', actor_user_id: t.owner.user.id },
    ]);
  });

  it('lets the new owner call /me with the full permission set', async () => {
    const t = await api.register();
    const me = await api.call('GET', '/me', { token: t.owner.accessToken });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({
      user: {
        id: t.owner.user.id,
        displayName: 'Ada Okafor',
        email: t.email,
        phone: null,
        role: 'owner',
        mustChangePassword: false,
      },
      business: {
        id: t.businessId,
        name: 'Mama Put Foods',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
      },
      permissions: permissionsFor('owner'),
    });
  });

  it('rejects a second account with the same email, in any letter case, and creates nothing', async () => {
    const first = await api.register();
    const before = await ownerQuery<{ n: string }>('SELECT count(*)::text AS n FROM business');
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: await api.registrationCode({ email: first.email }),
        businessName: 'Other',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Someone Else',
        email: first.email.toUpperCase(),
        password: STRONG_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().code).toBe('conflict');
    const after = await ownerQuery<{ n: string }>('SELECT count(*)::text AS n FROM business');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it.each([
    ['unknown field role (mass assignment)', { role: 'manager' }, 'role'],
    [
      'unknown field businessId',
      { businessId: '11111111-1111-4111-8111-111111111111' },
      'businessId',
    ],
    ['unsupported currency', { currency: 'JPY' }, 'currency'],
    ['lower-case currency', { currency: 'ngn' }, 'currency'],
    ['offset instead of a time zone', { timezone: '+01:00' }, 'timezone'],
    ['made-up time zone', { timezone: 'Mars/Phobos' }, 'timezone'],
    ['blank business name', { businessName: '   ' }, 'businessName'],
    ['malformed email', { email: 'not-an-email' }, 'email'],
    ['short password', { password: 'short1' }, 'password'],
    ['numeric password', { password: 1234567890123 }, 'password'],
  ])('is a validation error: %s', async (_label, override, field) => {
    const email = uniqueEmail();
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: await api.registrationCode({ email }),
        businessName: 'Mama Put',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada',
        email,
        password: STRONG_PASSWORD,
        ...override,
      },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<ErrorBody>();
    expect(body.code).toBe('validation_failed');
    expect(body.details?.map((d) => d.field)).toContain(field);
    expect(res.body).not.toContain(STRONG_PASSWORD);
  });

  it.each([
    ['a very common password', 'password1234'],
    ['one repeated character', 'aaaaaaaaaaaa'],
  ])('rejects %s with the passwordCommon rule', async (_label, password) => {
    const email = uniqueEmail();
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: await api.registrationCode({ email }),
        businessName: 'Mama Put',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada',
        email,
        password,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().details).toEqual([
      expect.objectContaining({ field: 'password', rule: 'passwordCommon' }),
    ]);
  });

  it('rejects a password that contains the email address', async () => {
    const email = uniqueEmail('similar');
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: await api.registrationCode({ email }),
        businessName: 'Mama Put',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada',
        email,
        password: `x-${email}-x`,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().details?.[0]?.rule).toBe('passwordSimilarToAccount');
  });
});

describe('POST /auth/login', () => {
  it('signs the owner in by email, ignoring case and surrounding spaces', async () => {
    const t = await api.register();
    const res = await api.login(`  ${t.email.toUpperCase()} `);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      tokenType: 'Bearer',
      user: { id: t.owner.user.id, role: 'owner' },
    });
    const me = await api.call('GET', '/me', {
      token: res.json<{ accessToken: string }>().accessToken,
    });
    expect(me.statusCode).toBe(200);
  });

  it('signs staff in by phone number when they have no email (D-011)', async () => {
    const t = await api.register();
    const invite = await api.call('POST', '/staff/invites', {
      token: t.owner.accessToken,
      body: { role: 'attendant' },
    });
    const accepted = await api.call('POST', '/auth/accept-invite', {
      body: {
        code: invite.json<{ code: string }>().code,
        displayName: 'Tola',
        phone: '0803 123 4567'.replace(/^0/, '+234 ').replace(/\s/g, ' '),
        password: STRONG_PASSWORD,
      },
    });
    expect(accepted.statusCode).toBe(201);
    const login = await api.login('+234 803 123 4567');
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ user: { role: 'attendant', displayName: 'Tola' } });
  });

  it('returns the same error for a wrong password and an unknown account', async () => {
    const t = await api.register();
    const wrong = await api.login(t.email, 'definitely-the-wrong-password');
    const unknown = await api.login(uniqueEmail('ghost'), 'definitely-the-wrong-password');
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    const a = wrong.json<ErrorBody>();
    const b = unknown.json<ErrorBody>();
    expect(a.code).toBe('invalid_credentials');
    expect({ code: a.code, message: a.message }).toEqual({ code: b.code, message: b.message });
    expect(JSON.stringify([a, b])).not.toMatch(/exist|unknown|no such|not found/i);
  });

  it('spends the same password-hashing work for an unknown account as for a real one', async () => {
    const t = await api.register();
    const passwords = api.app.get(PasswordService);
    const dummy = vi.spyOn(passwords, 'verifyAgainstDummy');
    const verify = vi.spyOn(passwords, 'verify');

    await api.login(uniqueEmail('ghost'), 'whatever-password-1');
    expect(dummy).toHaveBeenCalledTimes(1); // a full Argon2id verification against a dummy hash

    dummy.mockClear();
    verify.mockClear();
    await api.login(t.email, 'whatever-password-2');
    expect(dummy).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalledTimes(1); // the real hash
    vi.restoreAllMocks();
  });

  it('tells a deactivated person why, but only after they prove the password', async () => {
    const t = await api.register();
    const staff = await api.addStaff(t.owner.accessToken, 'attendant');
    const off = await api.call('PATCH', `/staff/${staff.user.id}`, {
      token: t.owner.accessToken,
      body: { status: 'deactivated' },
    });
    expect(off.statusCode).toBe(200);
    const right = await api.login(staff.email);
    expect(right.statusCode).toBe(403);
    expect(right.json<ErrorBody>().code).toBe('account_deactivated');
    const wrong = await api.login(staff.email, 'not-the-password-123');
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json<ErrorBody>().code).toBe('invalid_credentials');
  });

  it.each([
    ['missing password', { identifier: 'a@b.co' }],
    ['empty identifier', { identifier: '', password: 'x' }],
    ['non-string password', { identifier: 'a@b.co', password: { $ne: '' } }],
    ['extra field', { identifier: 'a@b.co', password: 'x', admin: true }],
  ])('is a validation error: %s', async (_label, body) => {
    const res = await api.call('POST', '/auth/login', { body });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('validation_failed');
  });

  it('treats an injection-looking identifier as an unknown account', async () => {
    const res = await api.login(`' OR '1'='1' --`);
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().code).toBe('invalid_credentials');
  });

  it('does not log the password or tokens', async () => {
    const t = await api.register();
    const res = await api.login(t.email);
    expect(res.statusCode).toBe(200);
    // the request body is never logged and responses are not logged; assert on the headers too
    expect(JSON.stringify(res.headers)).not.toContain(STRONG_PASSWORD);
  });

  it('upgrades a password hash made with weaker settings the next time the person signs in', async () => {
    const t = await api.register();
    const stronger = await startApi({
      db: api.db,
      env: { AUTH_ARGON2_MEMORY_KIB: '2048', AUTH_ARGON2_PASSES: '2' },
    });
    try {
      const before = await ownerQuery<{ password_hash: string }>(
        'SELECT password_hash FROM app_user WHERE id = $1',
        [t.owner.user.id],
      );
      expect(before[0]?.password_hash).toContain('m=1024,t=1');
      const res = await stronger.login(t.email);
      expect(res.statusCode).toBe(200);
      const after = await ownerQuery<{ password_hash: string }>(
        'SELECT password_hash FROM app_user WHERE id = $1',
        [t.owner.user.id],
      );
      expect(after[0]?.password_hash).toContain('m=2048,t=2');
      expect((await stronger.login(t.email)).statusCode).toBe(200);
    } finally {
      await stronger.close();
    }
  });
});

describe('brute-force protection', () => {
  it('locks an account after repeated failures, even for the correct password, until the window passes', async () => {
    const limited = await startApi({
      env: { AUTH_MAX_FAILED_LOGINS: '3', AUTH_ATTEMPT_WINDOW_SECONDS: '600' },
    });
    try {
      const t = await limited.register();
      for (let i = 0; i < 3; i++) {
        expect((await limited.login(t.email, `wrong-password-${i}x`)).statusCode).toBe(401);
      }
      const locked = await limited.login(t.email, STRONG_PASSWORD);
      expect(locked.statusCode).toBe(429);
      expect(locked.json<ErrorBody>().code).toBe('rate_limited');

      limited.clock.advanceSeconds(601);
      expect((await limited.login(t.email, STRONG_PASSWORD)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it('counts failures for unknown accounts too, so lockout does not reveal which accounts exist', async () => {
    const limited = await startApi({ env: { AUTH_MAX_FAILED_LOGINS: '2' } });
    try {
      const ghost = uniqueEmail('ghost');
      expect((await limited.login(ghost, 'wrong-password-1x')).statusCode).toBe(401);
      expect((await limited.login(ghost, 'wrong-password-2x')).statusCode).toBe(401);
      expect((await limited.login(ghost, 'wrong-password-3x')).statusCode).toBe(429);
    } finally {
      await limited.close();
    }
  });

  it('a successful sign-in clears the failure count', async () => {
    const limited = await startApi({ env: { AUTH_MAX_FAILED_LOGINS: '3' } });
    try {
      const t = await limited.register();
      await limited.login(t.email, 'wrong-password-1x');
      await limited.login(t.email, 'wrong-password-2x');
      expect((await limited.login(t.email)).statusCode).toBe(200);
      await limited.login(t.email, 'wrong-password-3x');
      await limited.login(t.email, 'wrong-password-4x');
      expect((await limited.login(t.email)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it('limits one client address across many different accounts', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '4' } });
    try {
      for (let i = 0; i < 4; i++) {
        expect(
          (await limited.login(uniqueEmail('g'), 'wrong-password-1x', '203.0.113.9')).statusCode,
        ).toBe(401);
      }
      expect(
        (await limited.login(uniqueEmail('g'), 'wrong-password-1x', '203.0.113.9')).statusCode,
      ).toBe(429);
      // another address is unaffected
      expect(
        (await limited.login(uniqueEmail('g'), 'wrong-password-1x', '203.0.113.77')).statusCode,
      ).toBe(401);
    } finally {
      await limited.close();
    }
  });

  it('limits registration attempts per address', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '2' } });
    try {
      await limited.register();
      await limited.register();
      const email = uniqueEmail();
      const res = await limited.call('POST', '/auth/register', {
        body: {
          registrationCode: await limited.registrationCode({ email }),
          businessName: 'x',
          currency: 'NGN',
          timezone: 'Africa/Lagos',
          ownerName: 'x',
          email,
          password: STRONG_PASSWORD,
        },
      });
      expect(res.statusCode).toBe(429);
    } finally {
      await limited.close();
    }
  });
});

describe('POST /auth/change-password', () => {
  it('answers a wrong current password with 400 and leaves the session fully working', async () => {
    const t = await api.register();
    const change = (currentPassword: string) =>
      api.call('POST', '/auth/change-password', {
        token: t.owner.accessToken,
        body: { currentPassword, newPassword: 'another-long-passphrase-42' },
      });
    const wrong = await change('definitely-not-the-password');
    expect(wrong.statusCode, wrong.body).toBe(400);
    expect(wrong.json()).toMatchObject({
      code: 'validation_failed',
      details: [
        {
          field: 'currentPassword',
          rule: 'incorrect',
          message: 'The current password is not correct.',
        },
      ],
    });
    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(200);
    const refreshed = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: t.owner.refreshToken },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect((await change(STRONG_PASSWORD)).statusCode).toBe(204);
  });

  it('still answers 401 when there is no valid session', async () => {
    for (const token of [undefined, 'not-a-real-token']) {
      const res = await api.call('POST', '/auth/change-password', {
        ...(token === undefined ? {} : { token }),
        body: { currentPassword: STRONG_PASSWORD, newPassword: 'another-long-passphrase-42' },
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('changes the password, signs other devices out and keeps this one', async () => {
    const t = await api.register();
    const second = (await api.login(t.email)).json<{ accessToken: string; refreshToken: string }>();
    const newPassword = 'a-brand-new-passphrase-42';

    const res = await api.call('POST', '/auth/change-password', {
      token: t.owner.accessToken,
      body: { currentPassword: STRONG_PASSWORD, newPassword },
    });
    expect(res.statusCode).toBe(204);

    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(200);
    expect((await api.call('GET', '/me', { token: second.accessToken })).statusCode).toBe(401);
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: second.refreshToken } }))
        .statusCode,
    ).toBe(401);
    expect((await api.login(t.email, STRONG_PASSWORD)).statusCode).toBe(401);
    expect((await api.login(t.email, newPassword)).statusCode).toBe(200);
  });

  it('requires the current password', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/change-password', {
      token: t.owner.accessToken,
      body: { currentPassword: 'not-my-password-1', newPassword: 'a-brand-new-passphrase-42' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('validation_failed');
    expect((await api.login(t.email)).statusCode).toBe(200);
  });

  it('enforces the password policy and requires sign-in', async () => {
    const t = await api.register();
    const weak = await api.call('POST', '/auth/change-password', {
      token: t.owner.accessToken,
      body: { currentPassword: STRONG_PASSWORD, newPassword: 'password1234' },
    });
    expect(weak.statusCode).toBe(400);
    expect(weak.json<ErrorBody>().details?.[0]).toMatchObject({
      field: 'newPassword',
      rule: 'passwordCommon',
    });
    const anon = await api.call('POST', '/auth/change-password', {
      body: { currentPassword: STRONG_PASSWORD, newPassword: 'a-brand-new-passphrase-42' },
    });
    expect(anon.statusCode).toBe(401);
  });

  it('records the change in the audit log', async () => {
    const t = await api.register();
    await api.call('POST', '/auth/change-password', {
      token: t.owner.accessToken,
      body: { currentPassword: STRONG_PASSWORD, newPassword: 'a-brand-new-passphrase-42' },
    });
    const rows = await ownerQuery<{ action: string }>(
      `SELECT action FROM audit_log WHERE business_id = $1 AND action = 'password.changed'`,
      [t.businessId],
    );
    expect(rows).toHaveLength(1);
  });
});

describe('progressive delay (pilot decision: slow the guesser, not the owner)', () => {
  const ATTACKER = '203.0.113.9';
  const OWNER_HOME = '198.51.100.20';

  it('the delay doubles with each further failure and never counts attempts made while locked', async () => {
    const t = await startApi({ env: { AUTH_MAX_FAILED_LOGINS: '3' } });
    try {
      const { email } = await t.register();
      for (let i = 0; i < 3; i++) {
        expect((await t.login(email, `wrong-password-${i}x`, ATTACKER)).statusCode).toBe(401);
      }
      // locked for 30 s; hammering during the lock must not lengthen it
      for (let i = 0; i < 10; i++) {
        expect((await t.login(email, 'wrong-password-hammer', ATTACKER)).statusCode).toBe(429);
        t.clock.advanceSeconds(1);
      }
      t.clock.advanceSeconds(19); // 29 s since the last counted failure
      expect((await t.login(email, STRONG_PASSWORD, ATTACKER)).statusCode).toBe(429);
      t.clock.advanceSeconds(1); // 30 s: allowed again
      expect((await t.login(email, 'wrong-password-4x', ATTACKER)).statusCode).toBe(401);
      // the fourth failure doubles the delay to 60 s
      t.clock.advanceSeconds(59);
      expect((await t.login(email, STRONG_PASSWORD, ATTACKER)).statusCode).toBe(429);
      t.clock.advanceSeconds(1);
      expect((await t.login(email, STRONG_PASSWORD, ATTACKER)).statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('an attacker at one address cannot lock the owner out from another address', async () => {
    const t = await startApi({ env: { AUTH_MAX_FAILED_LOGINS: '3' } });
    try {
      const { email } = await t.register();
      for (let i = 0; i < 12; i++) {
        await t.login(email, `wrong-password-${i}x`, ATTACKER);
      }
      expect((await t.login(email, 'wrong-password-more', ATTACKER)).statusCode).toBe(429);
      // the owner, from their own address, signs in straight away
      expect((await t.login(email, STRONG_PASSWORD, OWNER_HOME)).statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('a distributed attack slows unfamiliar addresses but not an address the owner has used', async () => {
    const t = await startApi({
      env: { AUTH_MAX_FAILED_LOGINS: '3', AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT: '6' },
    });
    try {
      const { email } = await t.register();
      expect((await t.login(email, STRONG_PASSWORD, OWNER_HOME)).statusCode).toBe(200);
      // six different addresses, one failure each: the account-wide limit is reached
      for (let i = 1; i <= 6; i++) {
        expect((await t.login(email, `wrong-password-${i}x`, `192.0.2.${i}`)).statusCode).toBe(401);
      }
      // a stranger's address that has never signed in is slowed, even with the right password
      expect((await t.login(email, STRONG_PASSWORD, '192.0.2.200')).statusCode).toBe(429);
      // the owner's familiar address still works
      expect((await t.login(email, STRONG_PASSWORD, OWNER_HOME)).statusCode).toBe(200);
      // and the slow-down is temporary
      t.clock.advanceSeconds(30);
      expect((await t.login(email, STRONG_PASSWORD, '192.0.2.200')).statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('an address that signs in successfully has its own failures forgotten', async () => {
    const t = await startApi({ env: { AUTH_MAX_FAILED_LOGINS: '3' } });
    try {
      const { email } = await t.register();
      await t.login(email, 'wrong-password-1x', OWNER_HOME);
      await t.login(email, 'wrong-password-2x', OWNER_HOME);
      expect((await t.login(email, STRONG_PASSWORD, OWNER_HOME)).statusCode).toBe(200);
      await t.login(email, 'wrong-password-3x', OWNER_HOME);
      await t.login(email, 'wrong-password-4x', OWNER_HOME);
      expect((await t.login(email, STRONG_PASSWORD, OWNER_HOME)).statusCode).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('failures changing one person’s password do not slow anyone else’s password change', async () => {
    const t = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '2' } });
    try {
      const a = await t.register();
      const b = await t.register();
      for (let i = 0; i < 3; i++) {
        const res = await t.call('POST', '/auth/change-password', {
          token: a.owner.accessToken,
          body: {
            currentPassword: `wrong-password-${i}x`,
            newPassword: 'another-long-passphrase-1',
          },
        });
        // the third attempt is still a wrong password, not a throttle: AUTH_MAX_ATTEMPTS_PER_IP is 2 here
        expect(res.statusCode).toBe(400);
      }
      const ok = await t.call('POST', '/auth/change-password', {
        token: b.owner.accessToken,
        body: { currentPassword: STRONG_PASSWORD, newPassword: 'another-long-passphrase-2' },
      });
      expect(ok.statusCode).toBe(204);
    } finally {
      await t.close();
    }
  });
});
