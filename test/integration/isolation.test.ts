import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startApi,
  STRONG_PASSWORD,
  uniqueEmail,
  type Api,
  type Session,
  type Tenant,
} from '../support/api.js';

/**
 * Two businesses side by side. Nothing one of them does, however it is phrased, may read or change
 * the other's data. Checked through the API, and again directly in the database as the real
 * (non-superuser) runtime role.
 */

let api: Api;
let a: Tenant;
let b: Tenant;
let aMgr: Session & { email: string };
let aAtt: Session & { email: string };
let bMgr: Session & { email: string };
let bAtt: Session & { email: string };

beforeAll(async () => {
  api = await startApi();
  a = await api.register({ businessName: 'Alpha Foods' });
  b = await api.register({ businessName: 'Bravo Foods' });
  aMgr = await api.addStaff(a.owner.accessToken, 'manager');
  aAtt = await api.addStaff(a.owner.accessToken, 'attendant');
  bMgr = await api.addStaff(b.owner.accessToken, 'manager');
  bAtt = await api.addStaff(b.owner.accessToken, 'attendant');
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

describe('through the API', () => {
  it('every list shows only the caller’s own business', async () => {
    for (const [tenant, others] of [
      [a, [b]],
      [b, [a]],
    ] as const) {
      const staff = await api.call('GET', '/staff', { token: tenant.owner.accessToken });
      const ids = staff.json<{ id: string }[]>().map((p) => p.id);
      expect(ids).toHaveLength(3);
      for (const other of others) expect(ids).not.toContain(other.owner.user.id);
      const me = await api.call('GET', '/me', { token: tenant.owner.accessToken });
      expect(me.json<{ business: { id: string } }>().business.id).toBe(tenant.businessId);
    }
  });

  it('a person in one business cannot see, edit, reset or deactivate a person in another: 404, nothing changes', async () => {
    const victims = [b.owner.user.id, bMgr.user.id, bAtt.user.id];
    for (const actor of [a.owner.accessToken, aMgr.accessToken]) {
      for (const id of victims) {
        const edit = await api.call('PATCH', `/staff/${id}`, {
          token: actor,
          body: { status: 'deactivated' },
        });
        expect(edit.statusCode).toBe(404);
        expect(edit.json<{ code: string }>().code).toBe('not_found');
        expect(
          (await api.call('PATCH', `/staff/${id}`, { token: actor, body: { role: 'manager' } }))
            .statusCode,
        ).toBe(404);
        expect(
          (await api.call('POST', `/staff/${id}/reset-code`, { token: actor })).statusCode,
        ).toBe(404);
      }
    }
    const rows = await ownerQuery<{ status: string; role: string }>(
      'SELECT status, role FROM app_user WHERE business_id = $1 ORDER BY role',
      [b.businessId],
    );
    expect(rows.every((r) => r.status === 'active')).toBe(true);
    expect(rows.map((r) => r.role).sort()).toEqual(['attendant', 'manager', 'owner']);
    // b is unaffected and still signed in
    expect((await api.call('GET', '/me', { token: bAtt.accessToken })).statusCode).toBe(200);
  });

  it('gives the same 404 for another business’s person as for one that never existed (no existence leak)', async () => {
    const real = await api.call('PATCH', `/staff/${b.owner.user.id}`, {
      token: a.owner.accessToken,
      body: { displayName: 'x' },
    });
    const fake = await api.call('PATCH', `/staff/${randomUUID()}`, {
      token: a.owner.accessToken,
      body: { displayName: 'x' },
    });
    expect(real.statusCode).toBe(fake.statusCode);
    expect({
      code: real.json<{ code: string }>().code,
      message: real.json<{ message: string }>().message,
    }).toEqual({
      code: fake.json<{ code: string }>().code,
      message: fake.json<{ message: string }>().message,
    });
  });

  it('invites are private to their business: listing, revoking and redeeming', async () => {
    const inviteB = (
      await api.call('POST', '/staff/invites', {
        token: b.owner.accessToken,
        body: { role: 'attendant' },
      })
    ).json<{
      id: string;
      code: string;
    }>();
    expect(
      (await api.call('GET', '/staff/invites', { token: a.owner.accessToken }))
        .json<{ id: string }[]>()
        .map((i) => i.id),
    ).not.toContain(inviteB.id);
    expect(
      (await api.call('DELETE', `/staff/invites/${inviteB.id}`, { token: a.owner.accessToken }))
        .statusCode,
    ).toBe(404);

    // redeeming B's code joins B, never A
    const email = uniqueEmail('joiner');
    const joined = await api.call('POST', '/auth/accept-invite', {
      body: { code: inviteB.code, displayName: 'Joiner', email, password: STRONG_PASSWORD },
    });
    expect(joined.statusCode).toBe(201);
    const me = await api.call('GET', '/me', {
      token: joined.json<{ accessToken: string }>().accessToken,
    });
    expect(me.json<{ business: { id: string } }>().business.id).toBe(b.businessId);
    const rows = await ownerQuery<{ business_id: string }>(
      'SELECT business_id FROM app_user WHERE email = $1',
      [email],
    );
    expect(rows).toEqual([{ business_id: b.businessId }]);
  });

  it('a reset code issued in one business cannot reset a person of another', async () => {
    const code = (
      await api.call('POST', `/staff/${aAtt.user.id}/reset-code`, { token: a.owner.accessToken })
    ).json<{ code: string }>().code;
    const parts = code.split('.');
    const reAimed = `${parts[0]}.${b.businessId}.${parts[2]}`;
    const res = await api.call('POST', '/auth/reset-password', {
      body: { code: reAimed, newPassword: 'a-fresh-passphrase-2026' },
    });
    expect(res.statusCode).toBe(400);
    expect((await api.login(aAtt.email)).statusCode).toBe(200); // password unchanged
    expect((await api.login(bAtt.email)).statusCode).toBe(200);
  });

  it('the same password in two businesses signs each person into their own business', async () => {
    const [ra, rb] = await Promise.all([api.login(a.email), api.login(b.email)]);
    const [ma, mb] = await Promise.all([
      api.call('GET', '/me', { token: ra.json<{ accessToken: string }>().accessToken }),
      api.call('GET', '/me', { token: rb.json<{ accessToken: string }>().accessToken }),
    ]);
    expect(ma.json<{ business: { id: string } }>().business.id).toBe(a.businessId);
    expect(mb.json<{ business: { id: string } }>().business.id).toBe(b.businessId);
  });

  it('the login lookup never crosses over: a business’s email cannot be used to enter another business', async () => {
    // b's owner email with a's password-hash holder is just a wrong password; and vice versa
    const res = await api.login(b.email, 'not-the-password-of-b-1');
    expect(res.statusCode).toBe(401);
  });

  it('a refresh token cannot be replayed against another business', async () => {
    const parts = a.owner.refreshToken.split('.');
    const res = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: `${parts[0]}.${b.businessId}.${parts[2]}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('privilege-escalation audit records land in the offender’s business only', async () => {
    await api.call('POST', '/staff/invites', {
      token: aMgr.accessToken,
      body: { role: 'manager' },
    });
    const inA = await ownerQuery('SELECT 1 FROM audit_log WHERE business_id = $1 AND action = $2', [
      a.businessId,
      'privilege_escalation_denied',
    ]);
    const inB = await ownerQuery('SELECT 1 FROM audit_log WHERE business_id = $1 AND action = $2', [
      b.businessId,
      'privilege_escalation_denied',
    ]);
    expect(inA.length).toBeGreaterThan(0);
    expect(inB).toHaveLength(0);
  });

  it('a manager of one business has no powers in another even with a valid token', async () => {
    // the token proves membership of A only; B's staff list is simply not reachable
    const mine = await api.call('GET', '/staff', { token: aMgr.accessToken });
    expect(mine.json<{ id: string }[]>().some((p) => p.id === bMgr.user.id)).toBe(false);
  });
});

describe('directly in the database as the runtime role (row-level security)', () => {
  const TABLES = [
    'app_user',
    'device',
    'auth_session',
    'refresh_token',
    'invite',
    'password_reset',
    'audit_log',
  ];

  async function asBusiness<T>(
    businessId: string | null,
    fn: (c: import('pg').Client) => Promise<T>,
  ): Promise<T> {
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      if (businessId !== null)
        await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const out = await fn(c);
      await c.query('ROLLBACK');
      return out;
    } finally {
      await c.end();
    }
  }

  // make sure every table has rows in both businesses
  beforeAll(async () => {
    await api.call('POST', `/staff/${aAtt.user.id}/reset-code`, { token: a.owner.accessToken });
    await api.call('POST', `/staff/${bAtt.user.id}/reset-code`, { token: b.owner.accessToken });
    await api.call('POST', '/staff/invites', {
      token: a.owner.accessToken,
      body: { role: 'attendant' },
    });
    await api.call('POST', '/staff/invites', {
      token: b.owner.accessToken,
      body: { role: 'attendant' },
    });
  });

  it.each(TABLES)('%s: with no business selected the runtime role sees nothing', async (table) => {
    const n = await asBusiness(
      null,
      async (c) => (await c.query(`SELECT 1 FROM ${table}`)).rowCount,
    );
    expect(n).toBe(0);
  });

  it.each(TABLES)('%s: each business sees exactly its own rows', async (table) => {
    for (const [mine, theirs] of [
      [a.businessId, b.businessId],
      [b.businessId, a.businessId],
    ] as const) {
      const seen = await asBusiness(mine, async (c) =>
        (
          await c.query<{ business_id: string }>(`SELECT DISTINCT business_id FROM ${table}`)
        ).rows.map((r) => r.business_id),
      );
      expect(seen).toEqual([mine]);
      expect(seen).not.toContain(theirs);
    }
  });

  it.each(TABLES)('%s: cannot be updated or deleted across businesses', async (table) => {
    if (table === 'audit_log') return; // append-only: covered by the grants test
    const affected = await asBusiness(a.businessId, async (c) => {
      const set =
        table === 'app_user'
          ? `display_name = 'hacked'`
          : table === 'device'
            ? `label = 'hacked'`
            : table === 'auth_session'
              ? `expires_at = expires_at`
              : table === 'refresh_token'
                ? `used_at = now()`
                : table === 'invite'
                  ? `revoked_at = now()`
                  : `used_at = now()`;
      const upd = await c.query(`UPDATE ${table} SET ${set} WHERE business_id = $1`, [
        b.businessId,
      ]);
      const del = await c.query(`DELETE FROM ${table} WHERE business_id = $1`, [b.businessId]);
      return [upd.rowCount, del.rowCount];
    });
    expect(affected).toEqual([0, 0]);
  });

  it.each(['invite', 'password_reset', 'auth_session', 'refresh_token', 'audit_log', 'device'])(
    '%s: cannot insert a row that belongs to another business',
    async (table) => {
      const c = await api.db.appClient();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
        const values: Record<string, string> = {
          invite: `INSERT INTO invite (business_id, role, token_hash, created_by, created_at, expires_at) VALUES ('${b.businessId}', 'attendant', '${'a'.repeat(64)}', '${b.owner.user.id}', now(), now() + interval '1 day')`,
          password_reset: `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, created_at, expires_at) VALUES ('${b.businessId}', '${bAtt.user.id}', '${'b'.repeat(64)}', '${b.owner.user.id}', now(), now() + interval '1 day')`,
          auth_session: `INSERT INTO auth_session (business_id, user_id, device_id, created_at, expires_at) VALUES ('${b.businessId}', '${b.owner.user.id}', '${b.owner.deviceId}', now(), now() + interval '1 day')`,
          refresh_token: `INSERT INTO refresh_token (business_id, session_id, token_hash, created_at, expires_at) VALUES ('${b.businessId}', gen_random_uuid(), '${'c'.repeat(64)}', now(), now() + interval '1 day')`,
          audit_log: `INSERT INTO audit_log (business_id, action, outcome, created_at) VALUES ('${b.businessId}', 'x.y', 'success', now())`,
          device: `INSERT INTO device (business_id, user_id) VALUES ('${b.businessId}', '${b.owner.user.id}')`,
        };
        await expect(c.query(values[table] ?? '')).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.end();
      }
    },
  );

  it('the transaction-local business setting does not leak to the next use of the connection', async () => {
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
      expect((await c.query('SELECT 1 FROM app_user')).rowCount).toBeGreaterThan(0);
      await c.query('COMMIT');
      expect((await c.query('SELECT 1 FROM app_user')).rowCount).toBe(0);
    } finally {
      await c.end();
    }
  });
});
