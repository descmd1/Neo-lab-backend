import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createRegistrationInvite,
  issueOwnerResetCode,
  listRegistrationInvites,
  OperatorError,
  revokeRegistrationInvite,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

/**
 * The operator commands run with the schema-owner role. Here that role is an ordinary one (not a
 * superuser, no BYPASSRLS), the same as production, so forced row-level security applies to the
 * command exactly as it would in real life.
 */
let db: TestDatabase;
let api: Api;
const OPERATOR = 'alice@ops-host';

beforeAll(async () => {
  db = await createTestDatabase({ migrate: true, ordinaryOwner: true });
  api = await startApi({ db });
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

async function withOperator<T>(
  work: (ctx: OperatorContext, c: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await db.ownerClient();
  try {
    return await work({ client, operator: OPERATOR, now: () => api.clock.now() }, client);
  } finally {
    await client.end();
  }
}

async function rows<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** Reads a tenant table the way the application does: scoped to one business (forced RLS). */
async function tenantRows<T extends object>(
  businessId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = await db.ownerClient();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
    const res = await c.query<T>(sql, params);
    await c.query('COMMIT');
    return res.rows;
  } finally {
    await c.end();
  }
}

interface ErrorBody {
  code: string;
}

describe('registration codes (operator command)', () => {
  it('creates a code that registers a business, and records who issued it and why', async () => {
    const issued = await withOperator((ctx) =>
      createRegistrationInvite(ctx, { note: 'Mama Put pilot', reason: 'ticket 41', days: 7 }),
    );
    expect(issued.code).toMatch(/^reg\.[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt.getTime() - api.clock.now().getTime()).toBe(7 * 86_400_000);
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: issued.code,
        businessName: 'Mama Put Foods',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada',
        email: uniqueEmail('op'),
        password: STRONG_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(201);
    const audit = await rows<{
      operator: string;
      reason: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT operator, reason, metadata FROM operator_audit WHERE action = 'operator.registration_invite_created'
        AND metadata->>'registrationInviteId' = $1`,
      [issued.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.operator).toBe(OPERATOR);
    expect(audit[0]?.reason).toBe('ticket 41');
    // the audit holds the invite id and label, never the code or its hash
    const text = JSON.stringify(audit);
    expect(text).not.toContain(issued.code);
    expect(text).not.toContain(issued.code.slice(4));
  });

  it('requires a reason and a note, and sensible bounds, and writes nothing when refused', async () => {
    const before = await rows<{ n: string }>('SELECT count(*) AS n FROM operator_audit');
    await withOperator(async (ctx) => {
      await expect(
        createRegistrationInvite(ctx, { note: 'x', reason: '  ', days: 7 }),
      ).rejects.toThrow(OperatorError);
      await expect(
        createRegistrationInvite(ctx, { note: '', reason: 'r', days: 7 }),
      ).rejects.toThrow(OperatorError);
      await expect(
        createRegistrationInvite(ctx, { note: 'x', reason: 'r', days: 0 }),
      ).rejects.toThrow(/1 to 90/);
      await expect(
        createRegistrationInvite(ctx, { note: 'x', reason: 'r', days: 91 }),
      ).rejects.toThrow(/1 to 90/);
      await expect(
        createRegistrationInvite(ctx, { note: 'x', reason: 'r', days: 1.5 }),
      ).rejects.toThrow(/whole number/);
      await expect(
        createRegistrationInvite(ctx, { note: 'x', reason: 'r', days: 7, email: 'not-an-email' }),
      ).rejects.toThrow(/valid email/);
      await expect(
        createRegistrationInvite(ctx, { note: 'x'.repeat(201), reason: 'r', days: 7 }),
      ).rejects.toThrow(/at most 200/);
    });
    const after = await rows<{ n: string }>('SELECT count(*) AS n FROM operator_audit');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('revoke ends an unused code, is audited, and cannot touch a used or already revoked one', async () => {
    const unused = await withOperator((ctx) =>
      createRegistrationInvite(ctx, { note: 'to revoke', reason: 'r', days: 3 }),
    );
    await withOperator((ctx) =>
      revokeRegistrationInvite(ctx, { id: unused.id, reason: 'sent to wrong person' }),
    );
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: unused.code,
        businessName: 'x',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'x',
        email: uniqueEmail('revoked'),
        password: STRONG_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
    await withOperator(async (ctx) => {
      await expect(
        revokeRegistrationInvite(ctx, { id: unused.id, reason: 'again' }),
      ).rejects.toThrow(/No such unused/);
    });
    const used = await withOperator((ctx) =>
      createRegistrationInvite(ctx, { note: 'will be used', reason: 'r', days: 3 }),
    );
    await api.register({ registrationCode: used.code });
    await withOperator(async (ctx) => {
      await expect(
        revokeRegistrationInvite(ctx, { id: used.id, reason: 'too late' }),
      ).rejects.toThrow(/No such unused/);
    });
    const log = await rows<{ action: string }>(
      `SELECT action FROM operator_audit WHERE metadata->>'registrationInviteId' = $1 ORDER BY created_at, id`,
      [unused.id],
    );
    expect(log.map((l) => l.action).sort()).toEqual([
      'operator.registration_invite_created',
      'operator.registration_invite_revoked',
    ]);
  });

  it('list shows status without any code or hash', async () => {
    const open = await withOperator((ctx) =>
      createRegistrationInvite(ctx, {
        note: 'listed',
        reason: 'r',
        days: 1,
        email: uniqueEmail('l'),
      }),
    );
    const list = await withOperator((ctx) => listRegistrationInvites(ctx));
    const mine = list.find((r) => r.id === open.id);
    expect(mine).toMatchObject({
      status: 'open',
      emailBound: true,
      note: 'listed',
      createdByOperator: OPERATOR,
    });
    expect(Object.keys(mine ?? {}).sort()).toEqual(
      ['createdAt', 'createdByOperator', 'emailBound', 'expiresAt', 'id', 'note', 'status'].sort(),
    );
    api.clock.advanceDays(2);
    const later = await withOperator((ctx) => listRegistrationInvites(ctx));
    expect(later.find((r) => r.id === open.id)?.status).toBe('expired');
  });
});

describe('owner password recovery (operator command)', () => {
  async function owner() {
    const t = await api.register();
    return t;
  }
  const issue = (
    email: string,
    over: Partial<{ reason: string; verifiedBy: string; ttlHours: number }> = {},
  ) =>
    withOperator((ctx) =>
      issueOwnerResetCode(ctx, {
        email,
        reason: 'owner locked out, ticket 77',
        verifiedBy: 'video call and registered phone number',
        ttlHours: 24,
        ...over,
      }),
    );

  it('issues a one-time code the owner uses to choose a new password; the operator never sees it', async () => {
    const t = await owner();
    const issued = await issue(t.email.toUpperCase());
    expect(issued).toMatchObject({ businessId: t.businessId, ownerUserId: t.owner.user.id });
    expect(issued.code).toMatch(/^rst\./);

    // before the reset the old password still works and the owner has a live session
    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(200);

    const newPassword = 'a-brand-new-passphrase-2026';
    const reset = await api.call('POST', '/auth/reset-password', {
      body: { code: issued.code, newPassword },
    });
    expect(reset.statusCode).toBe(204);

    expect((await api.login(t.email, STRONG_PASSWORD)).statusCode).toBe(401);
    expect((await api.login(t.email, newPassword)).statusCode).toBe(200);
    // every device the owner had is signed out
    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(401);
  });

  it('the code works once, and expires', async () => {
    const t = await owner();
    const issued = await issue(t.email);
    const ok = await api.call('POST', '/auth/reset-password', {
      body: { code: issued.code, newPassword: 'first-new-passphrase-1' },
    });
    expect(ok.statusCode).toBe(204);
    const again = await api.call('POST', '/auth/reset-password', {
      body: { code: issued.code, newPassword: 'second-new-passphrase-2' },
    });
    expect(again.statusCode).toBe(410);
    expect(again.json<ErrorBody>().code).toBe('code_used');

    const t2 = await owner();
    const late = await issue(t2.email, { ttlHours: 2 });
    api.clock.advanceHours(2);
    const expired = await api.call('POST', '/auth/reset-password', {
      body: { code: late.code, newPassword: 'third-new-passphrase-3' },
    });
    expect(expired.statusCode).toBe(410);
    expect(expired.json<ErrorBody>().code).toBe('code_expired');
  });

  it('issuing a new code cancels the earlier unused one', async () => {
    const t = await owner();
    const first = await issue(t.email);
    const second = await issue(t.email);
    const stale = await api.call('POST', '/auth/reset-password', {
      body: { code: first.code, newPassword: 'stale-new-passphrase-1' },
    });
    expect(stale.statusCode).toBe(410);
    expect(
      (
        await api.call('POST', '/auth/reset-password', {
          body: { code: second.code, newPassword: 'fresh-new-passphrase-2' },
        })
      ).statusCode,
    ).toBe(204);
  });

  it('is audited twice, without secrets: in the operator audit and in the business’s own audit log', async () => {
    const t = await owner();
    const issued = await issue(t.email, { reason: 'ticket 99', verifiedBy: 'in person' });
    const op = await rows<{
      operator: string;
      reason: string;
      business_id: string;
      target_user_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT operator, reason, business_id, target_user_id, metadata FROM operator_audit
        WHERE action = 'operator.owner_reset_code_issued' AND business_id = $1`,
      [t.businessId],
    );
    expect(op).toHaveLength(1);
    expect(op[0]).toMatchObject({
      operator: OPERATOR,
      reason: 'ticket 99',
      target_user_id: t.owner.user.id,
    });
    expect(op[0]?.metadata).toMatchObject({ verifiedBy: 'in person' });
    const own = await tenantRows<{ actor_user_id: string | null; outcome: string }>(
      t.businessId,
      `SELECT actor_user_id, outcome FROM audit_log WHERE business_id = $1 AND action = 'operator.owner_reset_code_issued'`,
      [t.businessId],
    );
    expect(own).toEqual([{ actor_user_id: null, outcome: 'success' }]);
    const everything = JSON.stringify([
      op,
      own,
      await tenantRows(t.businessId, 'SELECT * FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ]);
    expect(everything).not.toContain(issued.code);
    expect(everything).not.toContain(issued.code.split('.')[2]);
    const reset = await tenantRows<{ created_by: string | null; issued_by_operator: boolean }>(
      t.businessId,
      'SELECT created_by, issued_by_operator FROM password_reset WHERE business_id = $1',
      [t.businessId],
    );
    expect(reset).toEqual([{ created_by: null, issued_by_operator: true }]);
  });

  it('refuses, and records the refusal, for an unknown email, a manager and an attendant', async () => {
    const t = await owner();
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    await withOperator(async (ctx) => {
      await expect(
        issueOwnerResetCode(ctx, {
          email: uniqueEmail('ghost'),
          reason: 'r',
          verifiedBy: 'v',
          ttlHours: 24,
        }),
      ).rejects.toThrow(/No account uses that email/);
      await expect(
        issueOwnerResetCode(ctx, {
          email: manager.email,
          reason: 'r',
          verifiedBy: 'v',
          ttlHours: 24,
        }),
      ).rejects.toThrow(/not a business Owner/);
      await expect(
        issueOwnerResetCode(ctx, {
          email: attendant.email,
          reason: 'r',
          verifiedBy: 'v',
          ttlHours: 24,
        }),
      ).rejects.toThrow(/not a business Owner/);
    });
    const refused = await rows<{ metadata: { why: string }; business_id: string | null }>(
      `SELECT metadata, business_id FROM operator_audit WHERE action = 'operator.owner_reset_refused' AND (business_id = $1 OR business_id IS NULL)
        ORDER BY created_at, id`,
      [t.businessId],
    );
    expect(
      refused.filter((r) => r.business_id === t.businessId).map((r) => r.metadata.why),
    ).toEqual(['not_an_owner', 'not_an_owner']);
    // no reset code was created for any of them
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);
  });

  it('refuses a deactivated owner account and an empty reason or verification', async () => {
    const t = await owner();
    const c = await db.ownerClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [t.businessId]);
      await c.query(
        `UPDATE app_user SET status = 'deactivated', deactivated_at = now() WHERE id = $1`,
        [t.owner.user.id],
      );
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    await withOperator(async (ctx) => {
      await expect(
        issueOwnerResetCode(ctx, { email: t.email, reason: 'r', verifiedBy: 'v', ttlHours: 24 }),
      ).rejects.toThrow(/deactivated/);
      await expect(
        issueOwnerResetCode(ctx, { email: t.email, reason: '', verifiedBy: 'v', ttlHours: 24 }),
      ).rejects.toThrow(/reason is required/);
      await expect(
        issueOwnerResetCode(ctx, { email: t.email, reason: 'r', verifiedBy: ' ', ttlHours: 24 }),
      ).rejects.toThrow(/verified-by is required/);
      await expect(
        issueOwnerResetCode(ctx, { email: t.email, reason: 'r', verifiedBy: 'v', ttlHours: 0 }),
      ).rejects.toThrow(/1 to 168/);
    });
  });

  it('a reset code for one business’s owner cannot reset a user of another business', async () => {
    const a = await owner();
    const b = await owner();
    const issued = await issue(a.email);
    // the business id is inside the code; swapping it does not redirect the reset
    const [prefix, , secret] = issued.code.split('.');
    const forged = `${prefix}.${b.businessId}.${secret}`;
    const res = await api.call('POST', '/auth/reset-password', {
      body: { code: forged, newPassword: 'forged-new-passphrase-1' },
    });
    expect(res.statusCode).toBe(400);
    expect((await api.login(b.email, STRONG_PASSWORD)).statusCode).toBe(200);
  });
});

describe('the operator audit is append-only', () => {
  it('cannot be updated, deleted or truncated, even by the schema owner', async () => {
    await withOperator((ctx) =>
      createRegistrationInvite(ctx, { note: 'audit test', reason: 'r', days: 1 }),
    );
    const c = await db.ownerClient();
    try {
      await expect(c.query(`UPDATE operator_audit SET reason = 'edited'`)).rejects.toMatchObject({
        code: 'AF001',
      });
      await expect(c.query('DELETE FROM operator_audit')).rejects.toMatchObject({ code: 'AF001' });
      await expect(c.query('TRUNCATE operator_audit')).rejects.toMatchObject({ code: 'AF001' });
    } finally {
      await c.end();
    }
  });

  it('an action and its audit row succeed or fail together', async () => {
    const before = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    const c = await db.ownerClient();
    try {
      // make the audit insert fail (operator name empty violates its CHECK) after the invite insert
      const ctx: OperatorContext = { client: c, operator: ' ', now: () => api.clock.now() };
      await expect(
        createRegistrationInvite(ctx, { note: 'atomic', reason: 'r', days: 1 }),
      ).rejects.toThrow();
    } finally {
      await c.end();
    }
    const after = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    expect(after[0]?.n).toBe(before[0]?.n);
  });
});
