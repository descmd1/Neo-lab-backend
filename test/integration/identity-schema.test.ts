import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUPPORTED_CURRENCIES } from '../../src/modules/tenancy/currencies.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

/**
 * The identity tables enforce their own rules, so a bug in application code cannot create an
 * impossible state (an owner invite, a session on someone else's device, an editable audit trail).
 * Everything here talks to PostgreSQL directly.
 */

const HASH = 'x'.repeat(40);
const TOKEN = (c: string) => c.repeat(64);
const idOf = (r: { rows: { id: string }[] }): string => r.rows[0]?.id ?? '';
let db: TestDatabase;
let c: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase({ migrate: true });
  c = await db.ownerClient();
});
afterAll(async () => {
  await c.end();
  await db.drop();
});

interface Tenant {
  businessId: string;
  ownerId: string;
  managerId: string;
  attendantId: string;
  deviceId: string;
}

let n = 0;
async function tenant(): Promise<Tenant> {
  const businessId = randomUUID();
  await c.query(
    `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'B', 'NGN', 'Africa/Lagos')`,
    [businessId],
  );
  const user = async (role: string) => {
    const id = randomUUID();
    await c.query(
      `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash) VALUES ($1, $2, $3, $3, $4, $5)`,
      [id, businessId, role, `${role}-${n++}-${id}@example.test`, HASH],
    );
    return id;
  };
  const ownerId = await user('owner');
  const managerId = await user('manager');
  const attendantId = await user('attendant');
  const deviceId = randomUUID();
  await c.query(`INSERT INTO device (id, business_id, user_id) VALUES ($1, $2, $3)`, [
    deviceId,
    businessId,
    ownerId,
  ]);
  return { businessId, ownerId, managerId, attendantId, deviceId };
}

const NOW = `now()`;
const LATER = `now() + interval '1 day'`;

describe('app_user', () => {
  it('requires an email for an owner (D-011) but not for staff', async () => {
    const t = await tenant();
    const otherBusiness = randomUUID();
    await c.query(
      `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'B2', 'NGN', 'Africa/Lagos')`,
      [otherBusiness],
    );
    await expect(
      c.query(
        `INSERT INTO app_user (business_id, role, display_name, phone, password_hash) VALUES ($1, 'owner', 'x', '+2348030000100', $2)`,
        [otherBusiness, HASH],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      c.query(
        `INSERT INTO app_user (business_id, role, display_name, phone, password_hash) VALUES ($1, 'attendant', 'x', '+2348030000101', $2)`,
        [t.businessId, HASH],
      ),
    ).resolves.toBeDefined();
  });
});

describe('invite', () => {
  const insert = (t: Tenant, extra: Partial<Record<string, string>> = {}) => {
    const v = {
      business_id: `'${t.businessId}'`,
      role: `'attendant'`,
      token_hash: `'${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}'`,
      created_by: `'${t.ownerId}'`,
      created_at: NOW,
      expires_at: LATER,
      ...extra,
    };
    return c.query(
      `INSERT INTO invite (${Object.keys(v).join(',')}) VALUES (${Object.values(v).join(',')}) RETURNING id`,
    );
  };

  it('can never be for the owner role', async () => {
    const t = await tenant();
    await expect(insert(t, { role: `'owner'` })).rejects.toMatchObject({ code: '23514' });
    await expect(insert(t, { role: `'admin'` })).rejects.toMatchObject({ code: '23514' });
    await expect(insert(t, { role: `'manager'` })).resolves.toBeDefined();
  });

  it('rejects a malformed hash, a duplicate hash in one business, and an expiry before creation', async () => {
    const t = await tenant();
    await expect(insert(t, { token_hash: `'short'` })).rejects.toMatchObject({ code: '23514' });
    await expect(insert(t, { token_hash: `'${'G'.repeat(64)}'` })).rejects.toMatchObject({
      code: '23514',
    });
    await insert(t, { token_hash: `'${TOKEN('d')}'` });
    await expect(insert(t, { token_hash: `'${TOKEN('d')}'` })).rejects.toMatchObject({
      code: '23505',
    });
    await expect(insert(t, { expires_at: NOW })).rejects.toMatchObject({ code: '23514' });
    await expect(insert(t, { expires_at: `now() - interval '1 hour'` })).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('cannot be created by, or accepted by, a user of another business (composite foreign keys)', async () => {
    const a = await tenant();
    const b = await tenant();
    await expect(insert(a, { created_by: `'${b.ownerId}'` })).rejects.toMatchObject({
      code: '23503',
    });
    const id = idOf(await insert(a));
    await expect(
      c.query(`UPDATE invite SET accepted_at = now(), accepted_user_id = $1 WHERE id = $2`, [
        b.attendantId,
        id,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('whoever accepts must end up with exactly the invited role (defence against escalation)', async () => {
    const t = await tenant();
    const attendantInvite = idOf(await insert(t, { role: `'attendant'` }));
    // a manager (or the owner) cannot be recorded as having accepted an attendant invite
    for (const wrong of [t.managerId, t.ownerId]) {
      await expect(
        c.query(`UPDATE invite SET accepted_at = now(), accepted_user_id = $1 WHERE id = $2`, [
          wrong,
          attendantInvite,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      c.query(`UPDATE invite SET accepted_at = now(), accepted_user_id = $1 WHERE id = $2`, [
        t.attendantId,
        attendantInvite,
      ]),
    ).resolves.toBeDefined();
    const managerInvite = idOf(await insert(t, { role: `'manager'` }));
    await expect(
      c.query(`UPDATE invite SET accepted_at = now(), accepted_user_id = $1 WHERE id = $2`, [
        t.attendantId,
        managerInvite,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('cannot be both accepted and revoked, and acceptance needs both fields', async () => {
    const t = await tenant();
    const id = idOf(await insert(t));
    await expect(
      c.query(`UPDATE invite SET accepted_at = now() WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      c.query(`UPDATE invite SET accepted_user_id = $1 WHERE id = $2`, [t.attendantId, id]),
    ).rejects.toMatchObject({ code: '23514' });
    await c.query(`UPDATE invite SET revoked_at = now() WHERE id = $1`, [id]);
    await expect(
      c.query(`UPDATE invite SET accepted_at = now(), accepted_user_id = $1 WHERE id = $2`, [
        t.attendantId,
        id,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps its business immutable', async () => {
    const a = await tenant();
    const b = await tenant();
    const id = idOf(await insert(a));
    await expect(
      c.query(`UPDATE invite SET business_id = $1 WHERE id = $2`, [b.businessId, id]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('auth_session and refresh_token', () => {
  const session = (t: Tenant, extra: Partial<Record<string, string>> = {}) => {
    const v = {
      business_id: `'${t.businessId}'`,
      user_id: `'${t.ownerId}'`,
      device_id: `'${t.deviceId}'`,
      created_at: NOW,
      expires_at: LATER,
      ...extra,
    };
    return c.query(
      `INSERT INTO auth_session (${Object.keys(v).join(',')}) VALUES (${Object.values(v).join(',')}) RETURNING id`,
    );
  };

  it('can only be bound to a device that belongs to the same user', async () => {
    const t = await tenant();
    await session(t);
    await expect(session(t, { user_id: `'${t.managerId}'` })).rejects.toMatchObject({
      code: '23503',
    });
    const other = await tenant();
    await expect(session(t, { device_id: `'${other.deviceId}'` })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(session(t, { user_id: `'${other.ownerId}'` })).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('needs a reason whenever it is revoked, from a fixed list, and a positive lifetime', async () => {
    const t = await tenant();
    await expect(session(t, { revoked_at: NOW })).rejects.toMatchObject({ code: '23514' });
    await expect(session(t, { revoked_reason: `'logout'` })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      session(t, { revoked_at: NOW, revoked_reason: `'because'` }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      session(t, { revoked_at: NOW, revoked_reason: `'reuse_detected'` }),
    ).resolves.toBeDefined();
    await expect(session(t, { expires_at: NOW })).rejects.toMatchObject({ code: '23514' });
  });

  it('refresh tokens: hash format, uniqueness per business, and the session must be in the same business', async () => {
    const a = await tenant();
    const b = await tenant();
    const sa = idOf(await session(a));
    const insert = (business: string, sessionId: string, hash: string) =>
      c.query(
        `INSERT INTO refresh_token (business_id, session_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, now(), now() + interval '1 day')`,
        [business, sessionId, hash],
      );
    await expect(insert(a.businessId, sa, 'nothex')).rejects.toMatchObject({ code: '23514' });
    await insert(a.businessId, sa, TOKEN('1'));
    await expect(insert(a.businessId, sa, TOKEN('1'))).rejects.toMatchObject({ code: '23505' });
    await expect(insert(b.businessId, sa, TOKEN('2'))).rejects.toMatchObject({ code: '23503' });
  });
});

describe('password_reset', () => {
  it('belongs to a user of the same business, with a valid hash and a positive lifetime', async () => {
    const a = await tenant();
    const b = await tenant();
    const insert = (user: string, by: string, hash = TOKEN('e'), expires = LATER) =>
      c.query(
        `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, now(), ${expires})`,
        [a.businessId, user, hash, by],
      );
    await expect(insert(b.attendantId, a.ownerId, TOKEN('f'))).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insert(a.attendantId, b.ownerId, TOKEN('3'))).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insert(a.attendantId, a.ownerId, 'bad')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(a.attendantId, a.ownerId, TOKEN('4'), 'now()')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(a.attendantId, a.ownerId, TOKEN('5'))).resolves.toBeDefined();
    await expect(insert(a.attendantId, a.ownerId, TOKEN('5'))).rejects.toMatchObject({
      code: '23505',
    });
  });
});

describe('audit_log is append-only', () => {
  const add = (t: Tenant, extra: Partial<Record<string, string>> = {}) => {
    const v = {
      business_id: `'${t.businessId}'`,
      action: `'staff.updated'`,
      outcome: `'success'`,
      created_at: NOW,
      ...extra,
    };
    return c.query(
      `INSERT INTO audit_log (${Object.keys(v).join(',')}) VALUES (${Object.values(v).join(',')}) RETURNING id`,
    );
  };

  it('accepts well-formed rows and rejects malformed ones', async () => {
    const t = await tenant();
    await expect(
      add(t, {
        actor_user_id: `'${t.ownerId}'`,
        target_user_id: `'${t.attendantId}'`,
        metadata: `'{"a":1}'`,
      }),
    ).resolves.toBeDefined();
    await expect(add(t, { action: `'Bad Action!'` })).rejects.toMatchObject({ code: '23514' });
    await expect(add(t, { action: `''` })).rejects.toMatchObject({ code: '23514' });
    await expect(add(t, { outcome: `'maybe'` })).rejects.toMatchObject({ code: '23514' });
    await expect(add(t, { metadata: `'[1,2]'` })).rejects.toMatchObject({ code: '23514' });
    await expect(add(t, { request_id: `'${'r'.repeat(200)}'` })).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('cannot record an actor or target from another business', async () => {
    const a = await tenant();
    const b = await tenant();
    await expect(add(a, { actor_user_id: `'${b.ownerId}'` })).rejects.toMatchObject({
      code: '23503',
    });
    await expect(add(a, { target_user_id: `'${b.ownerId}'` })).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('rejects update, delete and truncate even for the schema owner (trigger AF001)', async () => {
    const t = await tenant();
    const id = idOf(await add(t));
    await expect(
      c.query(`UPDATE audit_log SET outcome = 'denied' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: 'AF001' });
    await expect(c.query(`DELETE FROM audit_log WHERE id = $1`, [id])).rejects.toMatchObject({
      code: 'AF001',
    });
    await expect(c.query(`TRUNCATE audit_log`)).rejects.toMatchObject({ code: 'AF001' });
    expect((await c.query(`SELECT outcome FROM audit_log WHERE id = $1`, [id])).rows[0]).toEqual({
      outcome: 'success',
    });
  });

  it('the runtime role can insert and read but has no UPDATE, DELETE or TRUNCATE privilege', async () => {
    const t = await tenant();
    const app = await db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [t.businessId]);
      await app.query(
        `INSERT INTO audit_log (business_id, action, outcome, created_at) VALUES ($1, 'x.y', 'success', now())`,
        [t.businessId],
      );
      expect((await app.query('SELECT 1 FROM audit_log')).rowCount).toBeGreaterThan(0);
      await app.query('ROLLBACK');
      for (const sql of [
        `UPDATE audit_log SET outcome = 'denied'`,
        `DELETE FROM audit_log`,
        `TRUNCATE audit_log`,
      ]) {
        await expect(app.query(sql), sql).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await app.end();
    }
  });
});

describe('row-level security on every identity table', () => {
  it.each(['auth_session', 'refresh_token', 'invite', 'password_reset', 'audit_log'])(
    '%s has row-level security enabled and forced with the tenant policy',
    async (table) => {
      const r = await c.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1`,
        [table],
      );
      expect(r.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = await c.query<{ qual: string; with_check: string }>(
        `SELECT qual, with_check FROM pg_policies WHERE tablename = $1`,
        [table],
      );
      expect(p.rows).toHaveLength(1);
      expect(p.rows[0]?.qual).toContain('app_current_business()');
      expect(p.rows[0]?.with_check).toContain('app_current_business()');
    },
  );

  it.each(['auth_session', 'refresh_token', 'invite', 'password_reset'])(
    '%s: business_id cannot be moved to another business',
    async (table) => {
      const a = await tenant();
      const b = await tenant();
      const sid = randomUUID();
      await c.query(
        `INSERT INTO auth_session (id, business_id, user_id, device_id, created_at, expires_at) VALUES ($1, $2, $3, $4, now(), now() + interval '1 day')`,
        [sid, a.businessId, a.ownerId, a.deviceId],
      );
      const rows: Record<string, string> = {
        auth_session: `SELECT id FROM auth_session WHERE id = '${sid}'`,
        refresh_token: `INSERT INTO refresh_token (business_id, session_id, token_hash, created_at, expires_at) VALUES ('${a.businessId}', '${sid}', '${TOKEN(String(Math.floor(Math.random() * 9)))}${randomUUID().replace(/-/g, '').slice(0, 0)}', now(), now() + interval '1 day') ON CONFLICT DO NOTHING RETURNING id`,
        invite: `INSERT INTO invite (business_id, role, token_hash, created_by, created_at, expires_at) VALUES ('${a.businessId}', 'attendant', '${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}', '${a.ownerId}', now(), now() + interval '1 day') RETURNING id`,
        password_reset: `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, created_at, expires_at) VALUES ('${a.businessId}', '${a.attendantId}', '${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}', '${a.ownerId}', now(), now() + interval '1 day') RETURNING id`,
      };
      const created = await c.query<{ id: string }>(rows[table] ?? '');
      const id = created.rows[0]?.id ?? sid;
      await expect(
        c.query(`UPDATE ${table} SET business_id = $1 WHERE id = $2`, [b.businessId, id]),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});

describe('the supported currency list', () => {
  it('equals the currency reference table, so sign-up and the database cannot disagree', async () => {
    const r = await c.query<{ code: string }>('SELECT code FROM currency ORDER BY code');
    expect(r.rows.map((x) => x.code)).toEqual([...SUPPORTED_CURRENCIES].sort());
  });
});
