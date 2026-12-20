import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { revokeRegistrationInvite } from '../../src/operator/commands.js';
import {
  harnessOperator,
  startApi,
  STRONG_PASSWORD,
  uniqueEmail,
  type Api,
} from '../support/api.js';

/**
 * Pilot decision: business registration is invite-only. A code issued by an operator is needed to
 * create a business and its single Owner. These tests cover missing, wrong, expired, reused,
 * revoked and mis-addressed codes, concurrency, and that the application cannot mint codes.
 */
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
}

const body = (over: Record<string, unknown> = {}) => ({
  businessName: 'Mama Put Foods',
  currency: 'NGN',
  timezone: 'Africa/Lagos',
  ownerName: 'Ada Okafor',
  email: uniqueEmail('reg'),
  password: STRONG_PASSWORD,
  ...over,
});

const register = (over: Record<string, unknown>, ip = '10.0.0.1') =>
  api.call('POST', '/auth/register', { body: body(over), ip });

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

describe('open sign-up (D-073): no registration code needed', () => {
  it.each([
    ['no code at all', undefined],
    ['an empty code', ''],
    ['a blank code', '   '],
  ])('with %s, creates exactly one business with one owner, signed in', async (_label, code) => {
    const email = uniqueEmail('open');
    const res = await register(code === undefined ? { email } : { email, registrationCode: code });
    expect(res.statusCode).toBe(201);
    const created = res.json<{ business: { id: string }; user: { role: string } }>();
    expect(created.user.role).toBe('owner');
    const owners = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM app_user WHERE business_id = $1 AND role = 'owner'`,
      [created.business.id],
    );
    expect(Number(owners[0]?.n)).toBe(1);
    const audit = await ownerQuery<{ metadata: { openSignUp?: boolean } }>(
      `SELECT metadata FROM audit_log WHERE business_id = $1 AND action = 'business.registered'`,
      [created.business.id],
    );
    expect(audit[0]?.metadata.openSignUp).toBe(true);
  });

  it('refuses a second business for an email that already has an account (409)', async () => {
    const email = uniqueEmail('twice');
    expect((await register({ email })).statusCode).toBe(201);
    const again = await register({ email });
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>().code).toBe('conflict');
  });
});

describe('a registration code that IS given is still checked and spent', () => {
  it.each([
    ['not a code', 'let-me-in'],
    [
      'another kind of code',
      `rt.${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.${'A'.repeat(43)}`,
    ],
    ['right shape, never issued', `reg.${'A'.repeat(43)}`],
    ['too long', `reg.${'A'.repeat(500)}`],
  ])('refuses %s with invalid_code (400) and creates nothing', async (_label, code) => {
    const email = uniqueEmail('badcode');
    const res = await register({ email, registrationCode: code });
    expect([400]).toContain(res.statusCode);
    expect(['invalid_code', 'validation_failed']).toContain(res.json<ErrorBody>().code);
    expect(await ownerQuery('SELECT 1 FROM app_user WHERE email = $1', [email])).toHaveLength(0);
  });

  it('a valid code creates exactly one business with exactly one owner and records which code', async () => {
    const email = uniqueEmail('ok');
    const code = await api.registrationCode({ email });
    const res = await register({ email, registrationCode: code });
    expect(res.statusCode).toBe(201);
    const created = res.json<{ business: { id: string }; user: { role: string } }>();
    expect(created.user.role).toBe('owner');
    const owners = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM app_user WHERE business_id = $1 AND role = 'owner'`,
      [created.business.id],
    );
    expect(Number(owners[0]?.n)).toBe(1);
    const spent = await ownerQuery<{ used_business_id: string; used_at: Date }>(
      'SELECT used_business_id, used_at FROM registration_invite WHERE used_business_id = $1',
      [created.business.id],
    );
    expect(spent).toHaveLength(1);
    const audit = await ownerQuery<{ metadata: { registrationInviteId?: string } }>(
      `SELECT metadata FROM audit_log WHERE business_id = $1 AND action = 'business.registered'`,
      [created.business.id],
    );
    expect(audit[0]?.metadata.registrationInviteId).toBeTypeOf('string');
  });

  it('a code works once: reuse is refused with code_used and creates no second business', async () => {
    const first = uniqueEmail('first');
    const code = await api.registrationCode({ email: first });
    expect((await register({ email: first, registrationCode: code })).statusCode).toBe(201);
    const email = uniqueEmail('reuse');
    const again = await register({ email, registrationCode: code });
    expect(again.statusCode).toBe(410);
    expect(again.json<ErrorBody>().code).toBe('code_used');
    expect(await ownerQuery('SELECT 1 FROM app_user WHERE email = $1', [email])).toHaveLength(0);
  });

  it('an expired code is refused with code_expired', async () => {
    const email = uniqueEmail('expired');
    const code = await api.registrationCode({ email, days: 2 });
    api.clock.advanceDays(2);
    const res = await register({ email, registrationCode: code });
    expect(res.statusCode).toBe(410);
    expect(res.json<ErrorBody>().code).toBe('code_expired');
  });

  it('a code is still valid one second before it expires', async () => {
    const email = uniqueEmail('edge');
    const code = await api.registrationCode({ email, days: 1 });
    api.clock.advanceDays(1);
    api.clock.advanceSeconds(-1);
    expect((await register({ email, registrationCode: code })).statusCode).toBe(201);
  });

  it('a revoked code is refused with invalid_code', async () => {
    const email = uniqueEmail('revoked');
    const code = await api.registrationCode({ email });
    // revoke the way an operator does (the command also writes the signed audit row the database requires)
    const c = await api.db.ownerClient();
    try {
      const id =
        (
          await c.query<{ id: string }>(
            "SELECT id FROM registration_invite WHERE token_hash = encode(sha256($1::bytea), 'hex')",
            [code],
          )
        ).rows[0]?.id ?? '';
      await revokeRegistrationInvite(
        { client: c, origin: 'test-host', now: () => api.clock.now(), key: harnessOperator.key },
        { id, reason: 'test fixture' },
      );
    } finally {
      await c.end();
    }
    const res = await register({ email, registrationCode: code });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
  });

  it('a code bound to an email works only for that address (any letter case) and otherwise answers invalid_code', async () => {
    const bound = uniqueEmail('bound');
    const code = await api.registrationCode({ email: bound });
    const wrong = await register({ email: uniqueEmail('other'), registrationCode: code });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json<ErrorBody>().code).toBe('invalid_code');
    // the wrong attempt did not spend it
    expect(
      (await register({ email: bound.toUpperCase(), registrationCode: code })).statusCode,
    ).toBe(201);
  });

  it('two people racing with the same code: exactly one business is created', async () => {
    // the code names one address, so the race is two sign-ups for that address from two places
    const email = uniqueEmail('race');
    const code = await api.registrationCode({ email });
    const results = await Promise.all([
      register({ email, registrationCode: code }, '10.0.0.11'),
      register({ email, registrationCode: code }, '10.0.0.12'),
    ]);
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses[0]).toBe(201);
    expect([400, 409, 410]).toContain(statuses[1]);
    const spent = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM registration_invite WHERE used_at IS NOT NULL AND token_hash = encode(sha256($1::bytea), 'hex')`,
      [code],
    );
    expect(Number(spent[0]?.n)).toBe(1);
  });

  it('five people racing with the same code and email: exactly one business and one owner', async () => {
    const email = uniqueEmail('race5');
    const code = await api.registrationCode({ email });
    const results = await Promise.all(
      [21, 22, 23, 24, 25].map((n) =>
        register(
          { email, registrationCode: code, businessName: `Race Foods ${email}` },
          `10.0.0.${n}`,
        ),
      ),
    );
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201))
      expect([400, 409, 410]).toContain(r.statusCode);
    const businesses = await ownerQuery<{ n: string }>(
      'SELECT count(*) n FROM business WHERE name = $1',
      [`Race Foods ${email}`],
    );
    expect(Number(businesses[0]?.n)).toBe(1);
    const owners = await ownerQuery<{ n: string }>(
      "SELECT count(*) n FROM app_user WHERE email = $1 AND role = 'owner'",
      [email],
    );
    expect(Number(owners[0]?.n)).toBe(1);
  });

  it('a failure AFTER the code is spent rolls back the business, the owner and the code spend', async () => {
    const email = uniqueEmail('rollback');
    const name = `Rollback Foods ${email}`;
    const code = await api.registrationCode({ email });
    const c = await api.db.ownerClient();
    try {
      // the last step of sign-up is the audit record; make it fail after the code, business and owner exist
      await c.query(
        `CREATE OR REPLACE FUNCTION test_fail_registered() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_fail_registered BEFORE INSERT ON audit_log FOR EACH ROW WHEN (NEW.action = 'business.registered') EXECUTE FUNCTION test_fail_registered()`,
      );
      try {
        const failed = await register({ email, registrationCode: code, businessName: name });
        expect(failed.statusCode).toBeGreaterThanOrEqual(500);
        expect((await c.query('SELECT 1 FROM business WHERE name = $1', [name])).rowCount).toBe(0);
        expect((await c.query('SELECT 1 FROM app_user WHERE email = $1', [email])).rowCount).toBe(
          0,
        );
        const spent = await c.query(
          "SELECT used_at FROM registration_invite WHERE token_hash = encode(sha256($1::bytea), 'hex')",
          [code],
        );
        expect(spent.rows[0]).toEqual({ used_at: null });
      } finally {
        await c.query('DROP TRIGGER IF EXISTS test_fail_registered ON audit_log');
        await c.query('DROP FUNCTION IF EXISTS test_fail_registered()');
      }
      // the code was never spent, so the same sign-up now succeeds
      const ok = await register({ email, registrationCode: code, businessName: name });
      expect(ok.statusCode).toBe(201);
      expect((await c.query('SELECT 1 FROM business WHERE name = $1', [name])).rowCount).toBe(1);
    } finally {
      await c.end();
    }
  });

  it('a one-character change to the code is refused as invalid_code', async () => {
    const email = uniqueEmail('tamper');
    const code = await api.registrationCode({ email });
    const last = code.endsWith('A') ? 'B' : 'A';
    const res = await register({ email, registrationCode: code.slice(0, -1) + last });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
    expect((await register({ email, registrationCode: code })).statusCode).toBe(201);
  });

  it('a sign-up that fails after the code check (weak password) does not spend the code', async () => {
    const email = uniqueEmail('weak');
    const code = await api.registrationCode({ email });
    const weak = await register({ email, registrationCode: code, password: 'password123' });
    expect(weak.statusCode).toBe(400);
    expect((await register({ email, registrationCode: code })).statusCode).toBe(201);
  });

  it('a duplicate email reports "already exists" only to someone holding a valid code', async () => {
    const owner = await api.register();
    // without a code the answer is the same as for any other stranger: no hint the email exists
    const stranger = await register({
      email: owner.email,
      registrationCode: `reg.${'A'.repeat(43)}`,
    });
    expect(stranger.statusCode).toBe(400);
    expect(stranger.json<ErrorBody>().code).toBe('invalid_code');
    // a code holder (an invited business) can still be told the address is taken, and keeps the code
    const code = await api.registrationCode({ email: owner.email });
    const holder = await register({ email: owner.email, registrationCode: code });
    expect(holder.statusCode).toBe(409);
    const spent = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM registration_invite WHERE used_at IS NOT NULL AND token_hash = encode(sha256($1::bytea), 'hex')`,
      [code],
    );
    expect(Number(spent[0]?.n)).toBe(0);
  });
});

describe('the email binding is mandatory, down to the database', () => {
  it('the database refuses a registration code with no email, even for the schema owner', async () => {
    await expect(
      ownerQuery(
        `INSERT INTO registration_invite (token_hash, note, created_by_operator, created_at, expires_at)
         VALUES (repeat('b', 64), 'x', 'x', now(), now() + interval '1 day')`,
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'registration_invite_email_required' });
  });

  it('the database refuses to blank the email of an existing code', async () => {
    await api.registrationCode({ email: uniqueEmail('blank') });
    await expect(
      ownerQuery('UPDATE registration_invite SET bound_email = NULL'),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('a legacy unbound row (from before the constraint) is never accepted by the application', async () => {
    const { generateRegistrationCode } =
      await import('../../src/modules/tenancy/registration-code.js');
    const { code, hash } = generateRegistrationCode();
    const email = uniqueEmail('legacy');
    const c = await api.db.ownerClient();
    try {
      // reproduce a database upgraded from 0004: the row exists, the constraint is NOT VALID
      await c.query('BEGIN');
      await c.query(
        'ALTER TABLE registration_invite DROP CONSTRAINT registration_invite_email_required, DROP CONSTRAINT registration_invite_operator_required',
      );
      await c.query(
        `INSERT INTO registration_invite (token_hash, note, created_by_operator, created_at, expires_at)
         VALUES ($1, 'legacy', 'x', now(), $2)`,
        [hash, new Date(api.clock.now().getTime() + 86_400_000)],
      );
      await c.query('SET CONSTRAINTS ALL IMMEDIATE'); // run the deferred audit check before the ALTER
      await c.query(
        'ALTER TABLE registration_invite ADD CONSTRAINT registration_invite_email_required CHECK (bound_email IS NOT NULL) NOT VALID, ADD CONSTRAINT registration_invite_operator_required CHECK (created_by_operator_id IS NOT NULL) NOT VALID',
      );
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    const res = await register({ email, registrationCode: code });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
    expect(await ownerQuery('SELECT 1 FROM app_user WHERE email = $1', [email])).toHaveLength(0);
  });
});

describe('the application cannot mint, extend or erase registration codes', () => {
  it('the runtime role cannot extend, erase or fake a code (0013 lets it issue a bound, attributed one and revoke only)', async () => {
    await api.registrationCode({ email: uniqueEmail('grants') });
    const app = await api.db.appClient();
    try {
      // an unbound or unattributed invitation is refused by the database even though INSERT is granted
      await expect(
        app.query(
          `INSERT INTO registration_invite (token_hash, note, created_by_operator, created_at, expires_at)
           VALUES (repeat('a', 64), 'x', 'x', now(), now() + interval '1 day')`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        app.query(`UPDATE registration_invite SET expires_at = now() + interval '9 years'`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('DELETE FROM registration_invite')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('TRUNCATE registration_invite')).rejects.toMatchObject({
        code: '42501',
      });
      // the hash is still readable (registration checks it) but is never returned by an operator route
      await expect(
        app.query('SELECT id, token_hash, used_at FROM registration_invite'),
      ).resolves.toBeDefined();
    } finally {
      await app.end();
    }
  });

  it('the runtime role has no access to the operator audit', async () => {
    const app = await api.db.appClient();
    try {
      await expect(app.query('SELECT * FROM operator_audit')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(
          `INSERT INTO operator_audit (created_at, operator, action, reason) VALUES (now(), 'x', 'x', 'x')`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });

  it('registration codes are stored hashed: the code cannot be recovered from the database', async () => {
    const code = await api.registrationCode({ email: uniqueEmail('hash') });
    const rows = await ownerQuery<Record<string, unknown>>('SELECT * FROM registration_invite');
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(JSON.stringify(rows)).not.toContain(code.slice(4));
  });
});

describe('there is no fixed or demo registration code', () => {
  it('a well-known code is refused even when the removed demo setting is present in the environment', async () => {
    const withLegacySetting = await startApi({ env: { AUTH_DEMO_REGISTRATION_CODE: '123456' } });
    try {
      for (const code of ['123456', ' 123456 ']) {
        const email = uniqueEmail('fixedcode');
        const res = await withLegacySetting.call('POST', '/auth/register', {
          body: body({ email, registrationCode: code }),
        });
        expect([400]).toContain(res.statusCode);
        expect(['invalid_code', 'validation_failed']).toContain(res.json<ErrorBody>().code);
        expect(
          await withLegacySetting.db.ownerClient().then(async (c) => {
            const r = await c.query('SELECT 1 FROM app_user WHERE email = $1', [email]);
            await c.end();
            return r.rows as unknown[];
          }),
        ).toHaveLength(0);
      }
    } finally {
      await withLegacySetting.close();
    }
  });
});
