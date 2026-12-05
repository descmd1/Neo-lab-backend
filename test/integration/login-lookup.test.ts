import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, STRONG_PASSWORD, uniqueEmail } from '../support/api.js';
import { createTestDatabase, OWNER_TEST_ROLE, type TestDatabase } from '../support/test-db.js';

/**
 * The login lookup is the one place a request finds a user before any business is known. These
 * tests pin down exactly what it can and cannot do (migration 0003).
 */

const HASH = 'x'.repeat(40);
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase({ migrate: true });
});
afterAll(async () => {
  await db.drop();
});

async function seed(
  c: pg.Client,
  opts: { email?: string | null; phone?: string | null; role?: string; businessId?: string } = {},
): Promise<{ businessId: string; userId: string }> {
  const businessId = opts.businessId ?? randomUUID();
  const userId = randomUUID();
  if (opts.businessId === undefined) {
    await c.query(
      `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'B', 'NGN', 'Africa/Lagos')`,
      [businessId],
    );
  }
  await c.query(
    `INSERT INTO app_user (id, business_id, role, display_name, email, phone, password_hash) VALUES ($1, $2, $3, 'U', $4, $5, $6)`,
    [
      userId,
      businessId,
      opts.role ?? 'owner',
      opts.email === undefined ? uniqueEmail() : opts.email,
      opts.phone ?? null,
      HASH,
    ],
  );
  return { businessId, userId };
}

async function resolve(c: pg.Client, identifier: string) {
  return (
    await c.query<{ business_id: string; user_id: string }>(
      'SELECT * FROM auth_resolve_login($1)',
      [identifier],
    )
  ).rows;
}

describe('the function itself', () => {
  it('is SECURITY DEFINER, has a pinned search_path, and returns only two columns', async () => {
    const c = await db.ownerClient();
    try {
      const r = await c.query<{ prosecdef: boolean; proconfig: string[] | null; result: string }>(`
        SELECT prosecdef, proconfig, pg_get_function_result(oid) AS result
          FROM pg_proc WHERE proname = 'auth_resolve_login'`);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]?.prosecdef).toBe(true);
      expect(r.rows[0]?.proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(r.rows[0]?.result).toBe('TABLE(business_id uuid, user_id uuid)');
    } finally {
      await c.end();
    }
  });

  it('the trigger function that feeds it is also definer with a pinned search_path', async () => {
    const c = await db.ownerClient();
    try {
      const r = await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
        `SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'sync_login_identity'`,
      );
      expect(r.rows[0]).toEqual({
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
      });
    } finally {
      await c.end();
    }
  });

  it('cannot be hijacked by an object in a schema the caller controls', async () => {
    const c = await db.appClient();
    try {
      // a temp table with the same name must not shadow public.login_identity inside the function
      await c.query(
        `CREATE TEMP TABLE login_identity (identifier text, business_id uuid, user_id uuid)`,
      );
      await c.query(
        `INSERT INTO login_identity VALUES ('evil@example.test', gen_random_uuid(), gen_random_uuid())`,
      );
      expect(await resolve(c, 'evil@example.test')).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('is not executable by a role that was never granted it (PUBLIC has no EXECUTE)', async () => {
    const admin = await db.adminClient();
    try {
      await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'afro_nogrant_test') THEN
          CREATE ROLE afro_nogrant_test NOLOGIN NOSUPERUSER NOBYPASSRLS;
        END IF; END $$`);
    } catch {
      // a parallel creation of the same role is fine
    } finally {
      await admin.end();
    }
    const c = await db.ownerClient();
    try {
      await c.query('GRANT USAGE ON SCHEMA public TO afro_nogrant_test');
      await c.query('SET ROLE afro_nogrant_test');
      await expect(c.query(`SELECT * FROM auth_resolve_login('a@b.co')`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(c.query('SELECT * FROM login_identity')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await c.query('RESET ROLE').catch(() => undefined);
      await c.end();
    }
  });
});

describe('what the runtime role can do with it', () => {
  it('finds a user by email or phone, ignoring case and surrounding spaces, and returns only ids', async () => {
    const o = await db.ownerClient();
    const { businessId, userId } = await seed(o, {
      email: 'Ada.Lovelace@Example.test'.toLowerCase(),
      phone: '+2348031234567',
    });
    await o.end();
    const c = await db.appClient();
    try {
      for (const id of [
        'ada.lovelace@example.test',
        '  ADA.LOVELACE@EXAMPLE.TEST ',
        '+2348031234567',
        ' +2348031234567',
      ]) {
        expect(await resolve(c, id), id).toEqual([{ business_id: businessId, user_id: userId }]);
      }
      const cols = await c.query(`SELECT * FROM auth_resolve_login('ada.lovelace@example.test')`);
      expect(cols.fields.map((f) => f.name)).toEqual(['business_id', 'user_id']);
    } finally {
      await c.end();
    }
  });

  it('answers nothing for an unknown identifier, an empty one, or an over-long one', async () => {
    const c = await db.appClient();
    try {
      for (const id of [
        'nobody@example.test',
        '',
        '   ',
        'x'.repeat(300) + '@example.test',
        '+19999999999',
      ]) {
        expect(await resolve(c, id), id.slice(0, 20)).toEqual([]);
      }
    } finally {
      await c.end();
    }
  });

  it('is an exact match only: wildcards, prefixes and injection cannot enumerate users', async () => {
    const o = await db.ownerClient();
    await seed(o, { email: 'enumerate-me@example.test' });
    await o.end();
    const c = await db.appClient();
    try {
      for (const probe of [
        '%',
        '%@example.test',
        '_numerate-me@example.test',
        'enumerate-me@',
        'enumerate-me',
        'enumerate-me@example.test%',
        `x' OR '1'='1`,
        `enumerate-me@example.test'; --`,
        '.*',
        '+',
      ]) {
        expect(await resolve(c, probe), probe).toEqual([]);
      }
    } finally {
      await c.end();
    }
  });

  it('cannot read the identity table, or write to it, directly', async () => {
    const c = await db.appClient();
    try {
      await expect(c.query('SELECT * FROM login_identity')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(c.query('SELECT count(*) FROM login_identity')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        c.query(
          `INSERT INTO login_identity VALUES ('x@y.co', gen_random_uuid(), gen_random_uuid())`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`UPDATE login_identity SET identifier = 'x'`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(c.query('DELETE FROM login_identity')).rejects.toMatchObject({ code: '42501' });
      await expect(c.query('TRUNCATE login_identity')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.end();
    }
  });

  it('does not weaken row-level security: app_user is still invisible without a business, and across businesses', async () => {
    const o = await db.ownerClient();
    const a = await seed(o);
    const b = await seed(o);
    await o.end();
    const c = await db.appClient();
    try {
      // the lookup tells us where the user lives...
      const found = await resolve(
        c,
        await (async () => {
          const oo = await db.ownerClient();
          try {
            return (
              (
                await oo.query<{ email: string }>('SELECT email FROM app_user WHERE id = $1', [
                  a.userId,
                ])
              ).rows[0]?.email ?? ''
            );
          } finally {
            await oo.end();
          }
        })(),
      );
      expect(found).toEqual([{ business_id: a.businessId, user_id: a.userId }]);
      // ...but reading the user itself still needs that business, and only that business
      expect((await c.query('SELECT 1 FROM app_user WHERE id = $1', [a.userId])).rowCount).toBe(0);
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [b.businessId]);
      expect((await c.query('SELECT 1 FROM app_user WHERE id = $1', [a.userId])).rowCount).toBe(0);
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
      expect((await c.query('SELECT 1 FROM app_user WHERE id = $1', [a.userId])).rowCount).toBe(1);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  it('never returns a password hash: the only columns reachable through the function are two ids', async () => {
    const c = await db.appClient();
    try {
      await expect(
        c.query(`SELECT password_hash FROM auth_resolve_login('a@b.co')`),
      ).rejects.toMatchObject({ code: '42703' });
    } finally {
      await c.end();
    }
  });
});

describe('the identity table follows app_user automatically', () => {
  const identifiers = async (c: pg.Client, userId: string) =>
    (
      await c.query<{ identifier: string }>(
        'SELECT identifier FROM login_identity WHERE user_id = $1 ORDER BY 1',
        [userId],
      )
    ).rows.map((r) => r.identifier);

  it('adds rows on insert, follows changes, and removes them when an identifier is dropped', async () => {
    const c = await db.ownerClient();
    try {
      const email = uniqueEmail('sync');
      const { userId } = await seed(c, { email, phone: '+2348030000001' });
      expect(await identifiers(c, userId)).toEqual([email, '+2348030000001'].sort());

      const email2 = uniqueEmail('sync2');
      await c.query('UPDATE app_user SET email = $1 WHERE id = $2', [email2, userId]);
      expect(await identifiers(c, userId)).toEqual([email2, '+2348030000001'].sort());
      expect(await resolve(c, email)).toEqual([]);
      expect(await resolve(c, email2)).toHaveLength(1);

      await c.query('UPDATE app_user SET phone = NULL WHERE id = $1', [userId]);
      expect(await identifiers(c, userId)).toEqual([email2]);

      await c.query(`UPDATE app_user SET display_name = 'Renamed' WHERE id = $1`, [userId]);
      expect(await identifiers(c, userId)).toEqual([email2]);
    } finally {
      await c.end();
    }
  });

  it('a user may have only a phone number (staff without email)', async () => {
    const c = await db.ownerClient();
    try {
      const { userId } = await seed(c, {
        email: null,
        phone: '+2348030000002',
        role: 'attendant',
      }).catch(async () => {
        // an attendant needs an owner in the business first
        const owner = await seed(c);
        return seed(c, {
          email: null,
          phone: '+2348030000002',
          role: 'attendant',
          businessId: owner.businessId,
        });
      });
      expect(await identifiers(c, userId)).toEqual(['+2348030000002']);
    } finally {
      await c.end();
    }
  });

  it('keeps identifiers unique across businesses', async () => {
    const c = await db.ownerClient();
    try {
      const email = uniqueEmail('unique');
      await seed(c, { email });
      await expect(seed(c, { email })).rejects.toMatchObject({ code: '23505' });
      await expect(seed(c, { email: null, phone: '+2348030000003' })).rejects.toMatchObject({
        code: '23514',
      }); // owner needs an email
    } finally {
      await c.end();
    }
  });

  it('removes the identity when the user row is deleted', async () => {
    const c = await db.ownerClient();
    try {
      const owner = await seed(c);
      const staff = await seed(c, { role: 'attendant', businessId: owner.businessId });
      expect(await identifiers(c, staff.userId)).toHaveLength(1);
      await c.query('DELETE FROM app_user WHERE id = $1', [staff.userId]);
      expect(await identifiers(c, staff.userId)).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('is rolled back together with a failed user insert', async () => {
    const c = await db.ownerClient();
    try {
      const email = uniqueEmail('atomic');
      const owner = await seed(c, { email });
      await expect(
        c.query(
          `INSERT INTO app_user (business_id, role, display_name, email, password_hash) VALUES ($1, 'owner', 'dup owner', $2, $3)`,
          [owner.businessId, uniqueEmail('x'), HASH],
        ),
      ).rejects.toMatchObject({ code: '23505' }); // second owner in a business
      const orphan = await c.query(
        `SELECT count(*)::int AS n FROM login_identity li WHERE NOT EXISTS (SELECT 1 FROM app_user u WHERE u.id = li.user_id)`,
      );
      expect(orphan.rows[0]).toEqual({ n: 0 });
    } finally {
      await c.end();
    }
  });
});

describe('when the migration owner is an ordinary role that row-level security binds', () => {
  // This is the managed-PostgreSQL situation. A SECURITY DEFINER function written directly over
  // app_user would silently find nobody here, because FORCE ROW LEVEL SECURITY binds the owner.
  let ordinary: TestDatabase;
  beforeAll(async () => {
    ordinary = await createTestDatabase({ migrate: true, ordinaryOwner: true });
  });
  afterAll(async () => {
    await ordinary.drop();
  });

  it('is really an ordinary role: not a superuser, no BYPASSRLS, and the owner of the tables', async () => {
    const c = await ordinary.ownerClient();
    try {
      const r = await c.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        owner: string;
        me: string;
      }>(`
        SELECT r.rolsuper, r.rolbypassrls, t.tableowner AS owner, current_user AS me
          FROM pg_roles r, pg_tables t WHERE r.rolname = current_user AND t.tablename = 'app_user'`);
      expect(r.rows[0]).toEqual({
        rolsuper: false,
        rolbypassrls: false,
        owner: OWNER_TEST_ROLE,
        me: OWNER_TEST_ROLE,
      });
    } finally {
      await c.end();
    }
  });

  it('the owner itself cannot see users (row-level security is forced on it)', async () => {
    const api = await startApi({ db: ordinary });
    try {
      const t = await api.register();
      const c = await ordinary.ownerClient();
      try {
        expect((await c.query('SELECT 1 FROM app_user')).rowCount).toBe(0);
        // yet the definer function, owned by that same role, still finds the user
        expect(await resolve(c, t.email)).toEqual([
          { business_id: t.businessId, user_id: t.owner.user.id },
        ]);
      } finally {
        await c.end();
      }
    } finally {
      await api.close();
    }
  });

  it('the whole identity flow works end to end: register, log in, invite, accept, reset, deactivate', async () => {
    const api = await startApi({ db: ordinary });
    try {
      const t = await api.register();
      const login = await api.login(t.email);
      expect(login.statusCode).toBe(200);

      const staff = await api.addStaff(t.owner.accessToken, 'attendant');
      expect((await api.login(staff.email)).statusCode).toBe(200);
      expect(
        (await api.call('GET', '/staff', { token: t.owner.accessToken })).json<unknown[]>(),
      ).toHaveLength(2);

      const reset = await api.call('POST', `/staff/${staff.user.id}/reset-code`, {
        token: t.owner.accessToken,
      });
      expect(reset.statusCode).toBe(201);
      const done = await api.call('POST', '/auth/reset-password', {
        body: { code: reset.json<{ code: string }>().code, newPassword: 'a-fresh-passphrase-2026' },
      });
      expect(done.statusCode).toBe(204);
      expect((await api.login(staff.email, 'a-fresh-passphrase-2026')).statusCode).toBe(200);

      await api.call('PATCH', `/staff/${staff.user.id}`, {
        token: t.owner.accessToken,
        body: { status: 'deactivated' },
      });
      expect((await api.login(staff.email, 'a-fresh-passphrase-2026')).statusCode).toBe(403);
      expect(STRONG_PASSWORD.length).toBeGreaterThan(10);
    } finally {
      await api.close();
    }
  });

  it('the runtime role still has no access to login_identity, only to the function', async () => {
    const c = await ordinary.appClient();
    try {
      await expect(c.query('SELECT * FROM login_identity')).rejects.toMatchObject({
        code: '42501',
      });
      expect(await resolve(c, 'nobody@example.test')).toEqual([]);
    } finally {
      await c.end();
    }
  });
});
