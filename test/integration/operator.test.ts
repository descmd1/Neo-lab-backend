import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveAddOperator,
  approveOwnerRecovery,
  bootstrapOperator,
  createRegistrationInvite,
  decideRequest,
  disableOperator,
  listOperators,
  listRegistrationInvites,
  listRequests,
  OperatorError,
  requestAddOperator,
  requestOwnerRecovery,
  revokeRegistrationInvite,
  verifyOperatorAudit,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { generateOperatorKey } from '../../src/operator/keys.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';
import { insertOperator, newOperator, type TestOperator } from '../support/operators.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

/**
 * The operator commands run with the schema-owner role. Here that role is an ordinary one (not a
 * superuser, no BYPASSRLS), the same as production, so forced row-level security applies to the
 * command exactly as it would in real life.
 *
 * Every person is a distinct key pair. The database connection is the SAME for everyone (the shared
 * owner credential): identity comes only from the key.
 */
let db: TestDatabase;
let api: Api;
const alice = newOperator('alice');
const bob = newOperator('bob');

async function registerOperator(
  database: TestDatabase,
  who: TestOperator,
  clock: () => Date,
): Promise<void> {
  const client = await database.ownerClient();
  try {
    await bootstrapOperator(
      { client, origin: 'install-host', now: clock },
      {
        handle: who.handle,
        displayName: `Test ${who.handle}`,
        publicKey: who.key.publicKey,
        fingerprint: who.key.fingerprint,
        reason: 'installation',
      },
    );
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase({ migrate: true, ordinaryOwner: true });
  api = await startApi({ db });
  await registerOperator(db, alice, () => api.clock.now());
  await registerOperator(db, bob, () => api.clock.now());
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

/** Runs a command as one person, over the shared database credential. */
async function as<T>(
  who: TestOperator | undefined,
  work: (ctx: OperatorContext, c: pg.Client) => Promise<T>,
  options: { database?: TestDatabase; now?: () => Date; origin?: string } = {},
): Promise<T> {
  const client = await (options.database ?? db).ownerClient();
  try {
    return await work(
      {
        client,
        origin: options.origin ?? 'ops-host',
        now: options.now ?? (() => api.clock.now()),
        ...(who === undefined ? {} : { key: who.key }),
      },
      client,
    );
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

const CHANNEL = 'call to the landline on the business registration, then a catalogue detail';

/** Each step happens one second later, so the audit trail has a definite order. */
const tick = (): void => {
  api.clock.advanceSeconds(1);
};

async function request(
  email: string,
  over: Partial<{ reason: string; channel: string }> = {},
  by: TestOperator = alice,
) {
  tick();
  return as(by, (ctx) =>
    requestOwnerRecovery(ctx, {
      email,
      reason: 'owner locked out, ticket 77',
      channel: CHANNEL,
      ...over,
    }),
  );
}

async function approve(
  requestId: string,
  by: TestOperator = bob,
  over: Partial<{ ttlHours: number; note: string }> = {},
) {
  tick();
  return as(by, (ctx) =>
    approveOwnerRecovery(ctx, {
      requestId,
      note: 'verified on the same call',
      ttlHours: 24,
      ...over,
    }),
  );
}

/** Full two-person recovery: alice requests, bob approves. */
async function recover(email: string) {
  const req = await request(email);
  const issued = await approve(req.requestId);
  return { req, issued };
}

async function newOwner() {
  return api.register();
}

// ------------------------------------------------------------------------------------------
describe('operator accounts', () => {
  it('registers the first two operators without a signature, and only while fewer than two exist', async () => {
    const ops = await as(undefined, (ctx) => listOperators(ctx));
    expect(ops.map((o) => [o.handle, o.status, o.addedVia])).toEqual(
      expect.arrayContaining([
        ['alice', 'active', 'bootstrap'],
        ['bob', 'active', 'bootstrap'],
      ]),
    );
    await expect(
      as(undefined, (ctx) =>
        bootstrapOperator(ctx, {
          handle: 'mallory',
          displayName: 'Mallory',
          publicKey: generateOperatorKey().publicKey,
          fingerprint: '0'.repeat(64),
          reason: 'x',
        }),
      ),
    ).rejects.toThrow(OperatorError);
    const third = newOperator('mallory');
    await expect(
      as(undefined, (ctx) =>
        bootstrapOperator(ctx, {
          handle: 'mallory',
          displayName: 'Mallory',
          publicKey: third.key.publicKey,
          fingerprint: third.key.fingerprint,
          reason: 'x',
        }),
      ),
    ).rejects.toThrow(/Bootstrap is closed/);
  });

  it('refuses a malformed key, a wrong fingerprint and a bad handle', async () => {
    const fresh = await createTestDatabase({ migrate: true, ordinaryOwner: true });
    try {
      const key = newOperator('carol').key;
      const base = {
        handle: 'carol',
        displayName: 'Carol',
        publicKey: key.publicKey,
        fingerprint: key.fingerprint,
        reason: 'install',
      };
      const boot = (over: Partial<typeof base>) =>
        as(undefined, (ctx) => bootstrapOperator(ctx, { ...base, ...over }), { database: fresh });
      await expect(boot({ publicKey: 'not-a-key' })).rejects.toThrow(/Ed25519/);
      await expect(boot({ fingerprint: 'a'.repeat(64) })).rejects.toThrow(/does not match/);
      await expect(boot({ handle: 'Carol Smith' })).rejects.toThrow(/handle/);
      await expect(boot({ reason: ' ' })).rejects.toThrow(/reason is required/);
      await expect(boot({})).resolves.toMatchObject({ handle: 'carol', status: 'active' });
    } finally {
      await fresh.drop();
    }
  });

  it('a third operator needs two existing operators to agree, and cannot approve their own addition', async () => {
    const dave = newOperator('dave');
    const req = await as(alice, (ctx) =>
      requestAddOperator(ctx, {
        handle: 'dave',
        displayName: 'Dave',
        publicKey: dave.key.publicKey,
        fingerprint: dave.key.fingerprint,
        reason: 'second shift',
      }),
    );
    // the requester cannot approve, whatever they type
    await expect(
      as(alice, (ctx) =>
        approveAddOperator(ctx, {
          requestId: req.requestId,
          fingerprint: dave.key.fingerprint,
          note: 'self',
        }),
      ),
    ).rejects.toThrow(/different operator/);
    // a key nobody registered cannot approve either
    await expect(
      as(newOperator('stranger'), (ctx) =>
        approveAddOperator(ctx, {
          requestId: req.requestId,
          fingerprint: dave.key.fingerprint,
          note: 'x',
        }),
      ),
    ).rejects.toThrow(/does not belong to an active operator/);
    // the approver must have compared the fingerprint
    await expect(
      as(bob, (ctx) =>
        approveAddOperator(ctx, {
          requestId: req.requestId,
          fingerprint: 'f'.repeat(64),
          note: 'x',
        }),
      ),
    ).rejects.toThrow(/does not match the request/);
    const added = await as(bob, (ctx) =>
      approveAddOperator(ctx, {
        requestId: req.requestId,
        fingerprint: dave.key.fingerprint.toUpperCase(),
        note: 'fingerprint read out on a call',
      }),
    );
    expect(added).toMatchObject({ handle: 'dave', status: 'active', addedVia: 'approved_request' });
    // dave can now act
    await expect(
      as(dave, (ctx) =>
        createRegistrationInvite(ctx, {
          note: 'by dave',
          reason: 'r',
          email: uniqueEmail('dave'),
          days: 1,
        }),
      ),
    ).resolves.toMatchObject({ boundEmail: expect.any(String) as string });
  });

  it('a disabled operator is refused everywhere, the refusal is recorded, and it cannot be undone', async () => {
    const erin = newOperator('erin');
    const c0 = await db.ownerClient();
    try {
      await insertOperator(c0, erin, api.clock.now());
    } finally {
      await c0.end();
    }
    await as(bob, (ctx) => disableOperator(ctx, { handle: 'erin', reason: 'laptop lost' }));
    await expect(
      as(erin, (ctx) =>
        createRegistrationInvite(ctx, {
          note: 'x',
          reason: 'r',
          email: uniqueEmail('erin'),
          days: 1,
        }),
      ),
    ).rejects.toThrow(/does not belong to an active operator/);
    const refusals = await rows<{ metadata: { why: string }; signature: string | null }>(
      `SELECT metadata, signature FROM operator_audit
        WHERE action = 'operator.authentication_refused' AND metadata->>'fingerprint' = $1`,
      [erin.key.fingerprint],
    );
    expect(refusals).toEqual([
      {
        metadata: expect.objectContaining({ why: 'operator_disabled' }) as unknown,
        signature: null,
      },
    ]);

    const c = await db.ownerClient();
    try {
      await expect(
        c.query(
          `UPDATE operator_account SET status = 'active', disabled_at = NULL WHERE handle = 'erin'`,
        ),
      ).rejects.toMatchObject({ code: 'AF002' });
      await expect(
        c.query(`UPDATE operator_account SET display_name = 'renamed' WHERE handle = 'erin'`),
      ).rejects.toMatchObject({ code: 'AF002' });
      await expect(c.query('DELETE FROM operator_account')).rejects.toMatchObject({
        code: 'AF002',
      });
      await expect(c.query('TRUNCATE operator_account')).rejects.toThrow();
    } finally {
      await c.end();
    }
  });
});

// ------------------------------------------------------------------------------------------
describe('authentication of every command', () => {
  it('a command with no key, or with a key nobody registered, does nothing', async () => {
    const before = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    await expect(
      as(undefined, (ctx) =>
        createRegistrationInvite(ctx, { note: 'n', reason: 'r', email: uniqueEmail('x'), days: 1 }),
      ),
    ).rejects.toThrow(/needs an operator key/);
    await expect(
      as(newOperator('nobody'), (ctx) =>
        createRegistrationInvite(ctx, { note: 'n', reason: 'r', email: uniqueEmail('x'), days: 1 }),
      ),
    ).rejects.toThrow(/does not belong to an active operator/);
    const after = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('knowing the shared database credential or a registered operator’s handle proves nothing', async () => {
    // someone with the DB connection and alice's public key (which is public) but not her private key
    const imposter = { handle: 'alice', key: generateOperatorKey() };
    await expect(as(imposter, (ctx) => listRegistrationInvites(ctx))).rejects.toThrow(
      /does not belong to an active operator/,
    );
    // a key object whose public half is copied from alice but signs with another private key
    const forged = {
      ...generateOperatorKey(),
      publicKey: alice.key.publicKey,
      fingerprint: alice.key.fingerprint,
    };
    await expect(
      as({ handle: 'alice', key: forged }, (ctx) =>
        createRegistrationInvite(ctx, {
          note: 'forged',
          reason: 'r',
          email: uniqueEmail('forged'),
          days: 1,
        }),
      ),
    ).rejects.toThrow();
    const verification = await rows<{ n: string }>(
      `SELECT count(*) AS n FROM registration_invite WHERE note = 'forged'`,
    );
    expect(verification[0]?.n).toBe('0');
    expect((await as(undefined, (_c, client) => verifyOperatorAudit(client))).problems).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
describe('registration codes (operator command)', () => {
  const create = (
    over: Partial<{ email: string; days: number; note: string; reason: string }> = {},
  ) =>
    as(alice, (ctx) =>
      createRegistrationInvite(ctx, {
        note: 'Mama Put pilot',
        reason: 'ticket 41',
        email: uniqueEmail('mp'),
        days: 7,
        ...over,
      }),
    );

  it('creates a code bound to one email that registers a business, and records who and why', async () => {
    const email = uniqueEmail('mp');
    const issued = await create({ email: ` ${email.toUpperCase()} ` });
    expect(issued.code).toMatch(/^reg\.[A-Za-z0-9_-]{43}$/);
    expect(issued.boundEmail).toBe(email);
    expect(issued.expiresAt.getTime() - api.clock.now().getTime()).toBe(7 * 86_400_000);
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: issued.code,
        businessName: 'Mama Put',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'Ada',
        email,
        password: STRONG_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(201);
    const audit = await rows<{
      operator: string;
      operator_id: string;
      reason: string;
      outcome: string;
      signature: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT operator, operator_id, reason, outcome, signature, metadata FROM operator_audit
        WHERE action = 'operator.registration_invite_created' AND metadata->>'registrationInviteId' = $1`,
      [issued.id],
    );
    const aliceId = (
      await rows<{ id: string }>(`SELECT id FROM operator_account WHERE handle = 'alice'`)
    )[0]?.id;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      operator: 'ops-host',
      operator_id: aliceId,
      reason: 'ticket 41',
      outcome: 'success',
    });
    expect(audit[0]?.signature).toBeTypeOf('string');
    expect(JSON.stringify(audit)).not.toContain(issued.code);
  });

  it('REQUIRES an email: missing, blank and malformed addresses are refused and create nothing', async () => {
    const before = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    for (const email of [undefined, '', '   ', 'not-an-email', 'a@b']) {
      await expect(
        as(alice, (ctx) =>
          createRegistrationInvite(ctx, {
            note: 'n',
            reason: 'r',
            days: 1,
            email: email as string,
          }),
        ),
      ).rejects.toThrow(OperatorError);
    }
    const after = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('refuses a missing reason or note and a life outside 1 to 90 days', async () => {
    await expect(create({ reason: ' ' })).rejects.toThrow(/reason is required/);
    await expect(create({ note: '' })).rejects.toThrow(/note is required/);
    await expect(create({ days: 0 })).rejects.toThrow(/1 to 90/);
    await expect(create({ days: 91 })).rejects.toThrow(/1 to 90/);
    await expect(create({ days: 1.5 })).rejects.toThrow(/1 to 90/);
  });

  it('revoke works once, is audited with the operator, and the code stops working', async () => {
    const email = uniqueEmail('rev');
    const issued = await create({ email });
    tick();
    await as(bob, (ctx) =>
      revokeRegistrationInvite(ctx, { id: issued.id, reason: 'sent to wrong person' }),
    );
    await expect(
      as(alice, (ctx) => revokeRegistrationInvite(ctx, { id: issued.id, reason: 'again' })),
    ).rejects.toThrow(/No such unused/);
    const res = await api.call('POST', '/auth/register', {
      body: {
        registrationCode: issued.code,
        businessName: 'x',
        currency: 'NGN',
        timezone: 'Africa/Lagos',
        ownerName: 'x',
        email,
        password: STRONG_PASSWORD,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
    const trail = await rows<{ action: string; handle: string }>(
      `SELECT a.action, o.handle FROM operator_audit a JOIN operator_account o ON o.id = a.operator_id
        WHERE a.metadata->>'registrationInviteId' = $1 ORDER BY a.created_at, a.id`,
      [issued.id],
    );
    expect(trail).toEqual([
      { action: 'operator.registration_invite_created', handle: 'alice' },
      { action: 'operator.registration_invite_revoked', handle: 'bob' },
    ]);
  });

  it('list shows status and the bound address, without any code or hash', async () => {
    const email = uniqueEmail('l');
    const open = await create({ email, note: 'listed', days: 1 });
    const list = await as(alice, (ctx) => listRegistrationInvites(ctx));
    const mine = list.find((r) => r.id === open.id);
    expect(mine).toMatchObject({
      status: 'open',
      boundEmail: email,
      note: 'listed',
      createdByOperator: 'alice',
    });
    expect(Object.keys(mine ?? {}).sort()).toEqual(
      ['boundEmail', 'createdAt', 'createdByOperator', 'expiresAt', 'id', 'note', 'status'].sort(),
    );
    api.clock.advanceDays(2);
    const later = await as(alice, (ctx) => listRegistrationInvites(ctx));
    expect(later.find((r) => r.id === open.id)?.status).toBe('expired');
  });
});

// ------------------------------------------------------------------------------------------
describe('owner password recovery needs two different, authenticated operators', () => {
  it('request issues nothing; the second operator’s approval issues a one-time code; the Owner chooses the password', async () => {
    const t = await newOwner();
    const req = await request(t.email.toUpperCase());
    expect(req).toMatchObject({ businessId: t.businessId });
    expect(req.otherActiveOperators).toBeGreaterThanOrEqual(1);
    // no code exists after the request
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);

    const issued = await approve(req.requestId);
    expect(issued).toMatchObject({
      businessId: t.businessId,
      ownerUserId: t.owner.user.id,
      requestedBy: 'alice',
      approvedBy: 'bob',
      verificationChannel: CHANNEL,
    });
    expect(issued.code).toMatch(/^rst\./);

    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(200);
    const newPassword = 'a-brand-new-passphrase-2026';
    const reset = await api.call('POST', '/auth/reset-password', {
      body: { code: issued.code, newPassword },
    });
    expect(reset.statusCode).toBe(204);
    expect((await api.login(t.email, STRONG_PASSWORD)).statusCode).toBe(401);
    expect((await api.login(t.email, newPassword)).statusCode).toBe(200);
    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(401);
  });

  it('records both authenticated identities, the channel, the business and the outcome, signed, and never the secret', async () => {
    const t = await newOwner();
    const { req, issued } = await recover(t.email);

    const trail = await rows<{
      action: string;
      outcome: string;
      operator: string;
      handle: string;
      co_handle: string | null;
      verification_channel: string | null;
      business_id: string | null;
      target_user_id: string | null;
      request_id: string | null;
      signature: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT a.action, a.outcome, a.operator, o.handle, c.handle AS co_handle, a.verification_channel,
              a.business_id, a.target_user_id, a.request_id, a.signature, a.metadata
         FROM operator_audit a
         JOIN operator_account o ON o.id = a.operator_id
         LEFT JOIN operator_account c ON c.id = a.co_operator_id
        WHERE a.request_id = $1 ORDER BY a.created_at, a.id`,
      [req.requestId],
    );
    expect(trail.map((r) => [r.action, r.outcome, r.handle, r.co_handle])).toEqual([
      ['operator.owner_recovery_requested', 'pending', 'alice', null],
      ['operator.owner_reset_code_issued', 'code_issued', 'bob', 'alice'],
    ]);
    for (const row of trail) {
      expect(row).toMatchObject({
        verification_channel: CHANNEL,
        business_id: t.businessId,
        target_user_id: t.owner.user.id,
        operator: 'ops-host',
      });
      expect(row.signature).toBeTypeOf('string');
    }

    const own = await tenantRows<{
      actor_user_id: string | null;
      outcome: string;
      metadata: Record<string, unknown>;
    }>(
      t.businessId,
      `SELECT actor_user_id, outcome, metadata FROM audit_log WHERE business_id = $1 AND action = 'operator.owner_reset_code_issued'`,
      [t.businessId],
    );
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ actor_user_id: null, outcome: 'success' });
    expect(own[0]?.metadata).toMatchObject({
      requestedBy: 'alice',
      approvedBy: 'bob',
      verificationChannel: CHANNEL,
    });

    const request = await rows<{
      status: string;
      decided_by: string;
      requester_id: string;
      reset_id: string;
    }>('SELECT status, decided_by, requester_id, reset_id FROM operator_request WHERE id = $1', [
      req.requestId,
    ]);
    expect(request[0]?.status).toBe('approved');
    expect(request[0]?.decided_by).not.toBe(request[0]?.requester_id);
    const reset = await tenantRows<{
      created_by: string | null;
      issued_by_operator: boolean;
      operator_request_id: string;
      id: string;
    }>(
      t.businessId,
      'SELECT id, created_by, issued_by_operator, operator_request_id FROM password_reset WHERE business_id = $1',
      [t.businessId],
    );
    expect(reset).toEqual([
      {
        id: request[0]?.reset_id,
        created_by: null,
        issued_by_operator: true,
        operator_request_id: req.requestId,
      },
    ]);

    // the secret is nowhere: not in the audit, the request, the tenant log or the reset row
    const everything = JSON.stringify([
      trail,
      own,
      reset,
      await rows('SELECT * FROM operator_request'),
      await rows('SELECT * FROM operator_audit'),
    ]);
    expect(everything).not.toContain(issued.code);
    expect(everything).not.toContain(issued.code.split('.')[2]);

    // every signature verifies, and the columns still say what was signed
    const verification = await as(undefined, (_c, client) => verifyOperatorAudit(client));
    expect(verification.problems).toEqual([]);
    expect(verification.checkedAudit).toBeGreaterThan(0);
    expect(verification.checkedRequests).toBeGreaterThan(0);
  });

  it('the requester can NEVER approve their own request, in the command or in the database', async () => {
    const t = await newOwner();
    const req = await request(t.email);
    await expect(approve(req.requestId, alice)).rejects.toThrow(/different operator/);
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);
    const refused = await rows<{ outcome: string; metadata: { why: string }; handle: string }>(
      `SELECT a.outcome, a.metadata, o.handle FROM operator_audit a JOIN operator_account o ON o.id = a.operator_id
        WHERE a.request_id = $1 AND a.action = 'operator.owner_recovery_approval_refused'`,
      [req.requestId],
    );
    expect(refused).toEqual([
      { outcome: 'refused', metadata: { why: 'same_operator' }, handle: 'alice' },
    ]);

    // even a person with the schema-owner credential writing SQL cannot record a self-approval
    const aliceId = (
      await rows<{ id: string }>(`SELECT id FROM operator_account WHERE handle = 'alice'`)
    )[0]?.id;
    const c = await db.ownerClient();
    try {
      await expect(
        c.query(
          `UPDATE operator_request SET status = 'approved', decided_by = requester_id, decided_at = now(),
                  decision_payload = 'x', decision_signature = 'x', reset_id = gen_random_uuid() WHERE id = $1`,
          [req.requestId],
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|AF002)$/) as string });
      expect(aliceId).toBeTypeOf('string');
    } finally {
      await c.end();
    }
    // the request is still pending and a different operator can still approve it
    expect((await approve(req.requestId)).code).toMatch(/^rst\./);
  });

  it('the database refuses an operator-issued reset code that has no approved two-person request', async () => {
    const t = await newOwner();
    const req = await request(t.email); // pending, not approved
    const c = await db.ownerClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [t.businessId]);
      // without a request id
      await expect(
        c.query(
          `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, issued_by_operator, created_at, expires_at)
           VALUES ($1, $2, repeat('c', 64), NULL, true, now(), now() + interval '1 day')`,
          [t.businessId, t.owner.user.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [t.businessId]);
      // with the id of a request that is still pending
      await expect(
        c.query(
          `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, issued_by_operator, operator_request_id, created_at, expires_at)
           VALUES ($1, $2, repeat('d', 64), NULL, true, $3, now(), now() + interval '1 day')`,
          [t.businessId, t.owner.user.id, req.requestId],
        ),
      ).rejects.toMatchObject({ code: 'AF002' });
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);
  });

  it('a request is bound to its signature: changing what was asked is refused', async () => {
    const t = await newOwner();
    const req = await request(t.email);
    const c = await db.ownerClient();
    try {
      await expect(
        c.query(
          `UPDATE operator_request SET verification_channel = 'a text message' WHERE id = $1`,
          [req.requestId],
        ),
      ).rejects.toMatchObject({ code: 'AF002' });
      await expect(
        c.query('DELETE FROM operator_request WHERE id = $1', [req.requestId]),
      ).rejects.toMatchObject({
        code: 'AF002',
      });
    } finally {
      await c.end();
    }
  });

  it('with only one operator available, recovery waits: nothing issues a code, and the request expires', async () => {
    const solo = await createTestDatabase({ migrate: true, ordinaryOwner: true });
    const soloApi = await startApi({ db: solo });
    try {
      const lone = newOperator('lone');
      await registerOperator(solo, lone, () => soloApi.clock.now());
      const t = await soloApi.register(); // the harness operator issues the code, then is switched off
      const c = await solo.ownerClient();
      try {
        await c.query(
          `UPDATE operator_account SET status = 'disabled', disabled_at = now() WHERE handle = 'harness'`,
        );
      } finally {
        await c.end();
      }
      const opts = { database: solo, now: () => soloApi.clock.now() };
      const req = await as(
        lone,
        (ctx) =>
          requestOwnerRecovery(ctx, { email: t.email, reason: 'locked out', channel: CHANNEL }),
        opts,
      );
      expect(req.otherActiveOperators).toBe(0);
      // the only operator cannot approve, however many times they try
      for (let i = 0; i < 2; i += 1) {
        await expect(
          as(
            lone,
            (ctx) =>
              approveOwnerRecovery(ctx, { requestId: req.requestId, note: 'me', ttlHours: 24 }),
            opts,
          ),
        ).rejects.toThrow(/different operator/);
      }
      // no command issues a code without a second operator, and the table agrees
      const resets = await solo.ownerClient();
      try {
        await resets.query('BEGIN');
        await resets.query(`SELECT set_config('app.business_id', $1, true)`, [t.businessId]);
        expect(
          (
            await resets.query('SELECT 1 FROM password_reset WHERE business_id = $1', [
              t.businessId,
            ])
          ).rowCount,
        ).toBe(0);
        await resets.query('COMMIT');
      } finally {
        await resets.end();
      }
      // later, still nothing; and once expired it cannot be approved by anyone
      soloApi.clock.advanceHours(25);
      const status = await as(lone, (ctx) => listRequests(ctx), opts);
      expect(status[0]?.status).toBe('expired');
      await expect(
        as(
          lone,
          (ctx) =>
            approveOwnerRecovery(ctx, { requestId: req.requestId, note: 'late', ttlHours: 24 }),
          opts,
        ),
      ).rejects.toThrow(/expired|different operator/);
    } finally {
      await soloApi.close();
      await solo.drop();
    }
  });

  it('refuses to approve after the request expired, and records it', async () => {
    const t = await newOwner();
    const req = await request(t.email);
    api.clock.advanceHours(25);
    await expect(approve(req.requestId)).rejects.toThrow(/expired/);
    const refused = await rows<{ metadata: { why: string } }>(
      `SELECT metadata FROM operator_audit WHERE request_id = $1 AND outcome = 'refused'`,
      [req.requestId],
    );
    expect(refused).toEqual([{ metadata: { why: 'expired' } }]);
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);
  });

  it('refuses to approve when the requester is no longer an active operator', async () => {
    const t = await newOwner();
    const frank = newOperator('frank');
    const c = await db.ownerClient();
    try {
      await insertOperator(c, frank, api.clock.now());
    } finally {
      await c.end();
    }
    const req = await request(t.email, {}, frank);
    await as(bob, (ctx) => disableOperator(ctx, { handle: 'frank', reason: 'key compromised' }));
    await expect(approve(req.requestId)).rejects.toThrow(/no longer an active operator/);
    expect(
      await tenantRows(t.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        t.businessId,
      ]),
    ).toHaveLength(0);
  });

  it('a request that does not match what the requester signed is refused', async () => {
    const t = await newOwner();
    const other = await newOwner();
    const req = await request(t.email);
    // rewrite who the request is for, with the update guard lifted (a schema owner could do this)
    const c = await db.ownerClient();
    try {
      await c.query('ALTER TABLE operator_request DISABLE TRIGGER operator_request_no_edit');
      await c.query(
        'UPDATE operator_request SET owner_user_id = $2, business_id = $3 WHERE id = $1',
        [req.requestId, other.owner.user.id, other.businessId],
      );
      await c.query('ALTER TABLE operator_request ENABLE TRIGGER operator_request_no_edit');
    } finally {
      await c.end();
    }
    await expect(approve(req.requestId)).rejects.toThrow(/does not match what they signed/);
    expect(
      await tenantRows(other.businessId, 'SELECT 1 FROM password_reset WHERE business_id = $1', [
        other.businessId,
      ]),
    ).toHaveLength(0);
    const verification = await as(undefined, (_c, client) => verifyOperatorAudit(client));
    expect(verification.problems.some((p) => p.includes(req.requestId))).toBe(true);
    // tidy up so later verification tests start clean
    const c2 = await db.ownerClient();
    try {
      await c2.query('ALTER TABLE operator_request DISABLE TRIGGER operator_request_no_edit');
      await c2.query(
        'UPDATE operator_request SET owner_user_id = $2, business_id = $3 WHERE id = $1',
        [req.requestId, t.owner.user.id, t.businessId],
      );
      await c2.query('ALTER TABLE operator_request ENABLE TRIGGER operator_request_no_edit');
    } finally {
      await c2.end();
    }
  });

  it('a second approved recovery cancels the earlier unused code', async () => {
    const t = await newOwner();
    const first = (await recover(t.email)).issued;
    const second = (await recover(t.email)).issued;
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

  it('the code works once and expires', async () => {
    const t = await newOwner();
    const { issued } = await recover(t.email);
    expect(
      (
        await api.call('POST', '/auth/reset-password', {
          body: { code: issued.code, newPassword: 'first-new-passphrase-1' },
        })
      ).statusCode,
    ).toBe(204);
    const again = await api.call('POST', '/auth/reset-password', {
      body: { code: issued.code, newPassword: 'second-new-passphrase-2' },
    });
    expect(again.statusCode).toBe(410);
    expect(again.json<ErrorBody>().code).toBe('code_used');

    const t2 = await newOwner();
    const req = await request(t2.email);
    const late = await approve(req.requestId, bob, { ttlHours: 2 });
    api.clock.advanceHours(2);
    const expired = await api.call('POST', '/auth/reset-password', {
      body: { code: late.code, newPassword: 'third-new-passphrase-3' },
    });
    expect(expired.statusCode).toBe(410);
    expect(expired.json<ErrorBody>().code).toBe('code_expired');
  });

  it('refuses, and records the refusal, for an unknown email, a manager, an attendant and a deactivated owner', async () => {
    const t = await newOwner();
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    await expect(request(uniqueEmail('ghost'))).rejects.toThrow(/No account uses that email/);
    await expect(request(manager.email)).rejects.toThrow(/not a business Owner/);
    await expect(request(attendant.email)).rejects.toThrow(/not a business Owner/);
    const gone = await newOwner();
    const c = await db.ownerClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [gone.businessId]);
      await c.query(
        `UPDATE app_user SET status = 'deactivated', deactivated_at = now() WHERE id = $1`,
        [gone.owner.user.id],
      );
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    await expect(request(gone.email)).rejects.toThrow(/deactivated/);

    const refused = await rows<{ metadata: { why: string }; handle: string }>(
      `SELECT a.metadata, o.handle FROM operator_audit a JOIN operator_account o ON o.id = a.operator_id
        WHERE a.action = 'operator.owner_recovery_requested' AND a.outcome = 'refused'
          AND (a.business_id = $1 OR a.business_id = $2) ORDER BY a.created_at, a.id`,
      [t.businessId, gone.businessId],
    );
    expect(refused.map((r) => [r.handle, r.metadata.why])).toEqual([
      ['alice', 'not_an_owner'],
      ['alice', 'not_an_owner'],
      ['alice', 'owner_deactivated'],
    ]);
    expect(
      await rows('SELECT 1 FROM operator_request WHERE business_id = $1 OR business_id = $2', [
        t.businessId,
        gone.businessId,
      ]),
    ).toHaveLength(0);
  });

  it('requires a reason and the verification channel, and only one request per Owner at a time', async () => {
    const t = await newOwner();
    await expect(request(t.email, { reason: ' ' })).rejects.toThrow(/reason is required/);
    await expect(request(t.email, { channel: '' })).rejects.toThrow(/channel is required/);
    const first = await request(t.email);
    await expect(request(t.email)).rejects.toThrow(/already pending/);
    await as(alice, (ctx) =>
      decideRequest(ctx, {
        requestId: first.requestId,
        decision: 'cancelled',
        note: 'wrong person',
      }),
    );
    await expect(request(t.email)).resolves.toBeDefined();
  });

  it('reject needs a different operator, cancel only the requester; a decided request cannot be approved', async () => {
    const t = await newOwner();
    const req = await request(t.email);
    await expect(
      as(alice, (ctx) =>
        decideRequest(ctx, { requestId: req.requestId, decision: 'rejected', note: 'self' }),
      ),
    ).rejects.toThrow(/cancel it instead/);
    await expect(
      as(bob, (ctx) =>
        decideRequest(ctx, { requestId: req.requestId, decision: 'cancelled', note: 'not mine' }),
      ),
    ).rejects.toThrow(/Only the operator who made/);
    tick();
    await as(bob, (ctx) =>
      decideRequest(ctx, {
        requestId: req.requestId,
        decision: 'rejected',
        note: 'could not confirm identity',
      }),
    );
    await expect(approve(req.requestId)).rejects.toThrow(/already rejected/);
    const trail = await rows<{ action: string; handle: string }>(
      `SELECT a.action, o.handle FROM operator_audit a JOIN operator_account o ON o.id = a.operator_id
        WHERE a.request_id = $1 ORDER BY a.created_at, a.id`,
      [req.requestId],
    );
    expect(trail.map((r) => [r.action, r.handle])).toEqual([
      ['operator.owner_recovery_requested', 'alice'],
      ['operator.owner_recovery_rejected', 'bob'],
      ['operator.owner_recovery_approval_refused', 'bob'],
    ]);
  });

  it('a reset code for one business’s owner cannot reset a user of another business', async () => {
    const a = await newOwner();
    const b = await newOwner();
    const { issued } = await recover(a.email);
    const [prefix, , secret] = issued.code.split('.');
    const forged = `${prefix}.${b.businessId}.${secret}`;
    const res = await api.call('POST', '/auth/reset-password', {
      body: { code: forged, newPassword: 'forged-new-passphrase-1' },
    });
    expect(res.statusCode).toBe(400);
    expect((await api.login(b.email, STRONG_PASSWORD)).statusCode).toBe(200);
  });

  it('the application role cannot read or write operator accounts, requests or the audit', async () => {
    const app = await db.appClient();
    try {
      // requests and the audit are unreadable; accounts expose public identity columns only (0013)
      for (const table of ['operator_request', 'operator_audit']) {
        await expect(app.query(`SELECT 1 FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
      }
      for (const table of ['operator_account', 'operator_request', 'operator_audit']) {
        await expect(app.query(`DELETE FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
      }
      await expect(app.query('SELECT * FROM operator_account')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`UPDATE operator_account SET status = 'active'`),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });
});

// ------------------------------------------------------------------------------------------
describe('the operator audit', () => {
  it('cannot be updated, deleted or truncated, even by the schema owner', async () => {
    await as(alice, (ctx) =>
      createRegistrationInvite(ctx, {
        note: 'audit test',
        reason: 'r',
        email: uniqueEmail('a'),
        days: 1,
      }),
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

  it('tampering by someone who disables the trigger is detected by verification', async () => {
    await as(alice, (ctx) =>
      createRegistrationInvite(ctx, {
        note: 'tamper',
        reason: 'original reason',
        email: uniqueEmail('t'),
        days: 1,
      }),
    );
    expect((await as(undefined, (_c, client) => verifyOperatorAudit(client))).problems).toEqual([]);
    const c = await db.ownerClient();
    try {
      await c.query('ALTER TABLE operator_audit DISABLE TRIGGER operator_audit_no_update_delete');
      await c.query(
        `UPDATE operator_audit SET reason = 'edited later' WHERE reason = 'original reason'`,
      );
      await c.query('ALTER TABLE operator_audit ENABLE TRIGGER operator_audit_no_update_delete');
      const bad = await verifyOperatorAudit(c);
      expect(bad.problems.some((p) => p.includes('columns differ from what was signed'))).toBe(
        true,
      );
      // put it back so this does not hide a real failure in other tests
      await c.query('ALTER TABLE operator_audit DISABLE TRIGGER operator_audit_no_update_delete');
      await c.query(
        `UPDATE operator_audit SET reason = 'original reason' WHERE reason = 'edited later'`,
      );
      await c.query('ALTER TABLE operator_audit ENABLE TRIGGER operator_audit_no_update_delete');
      expect((await verifyOperatorAudit(c)).problems).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('an action and its audit row succeed or fail together', async () => {
    const before = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    // an empty origin makes the audit insert fail after the invite insert
    await expect(
      as(
        alice,
        (ctx) =>
          createRegistrationInvite(ctx, {
            note: 'atomic',
            reason: 'r',
            email: uniqueEmail('at'),
            days: 1,
          }),
        { origin: ' ' },
      ),
    ).rejects.toThrow();
    const after = await rows<{ n: string }>('SELECT count(*) AS n FROM registration_invite');
    expect(after[0]?.n).toBe(before[0]?.n);
  });
});
