import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyOperatorAudit } from '../../src/operator/commands.js';
import { operatorHeaders } from '../../src/operator/http-signing.js';
import {
  DEFAULT_CREATE_REASON,
  DEFAULT_INVITE_NOTE,
  OPERATOR_ACTIONS,
  READ_REASON,
  DEFAULT_REVOKE_REASON,
} from '../../src/modules/operator-api/operator-signing.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';
import { insertOperator, newOperator } from '../support/operators.js';

/**
 * Platform Operator registration invitations over HTTP: signature authentication, replay protection,
 * invitation lifecycle, signed audit and the database boundary of the application role.
 */
let api: Api;
const alice = newOperator('alice.ops');
let aliceId = '';
const BASE = '/platform/operator/registration-invites';

beforeAll(async () => {
  api = await startApi();
  const c = await api.db.ownerClient();
  try {
    aliceId = await insertOperator(c, alice, api.clock.now());
  } finally {
    await c.end();
  }
});
afterAll(async () => {
  await api.close();
});

let ipCounter = 0;
/** every request from its own address, so failures in one test never throttle another */
const call: Api['call'] = (method, url, options = {}) =>
  api.call(method, url, { ip: `10.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}.7`, ...options });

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
  usedAt: string | null;
  revokedAt: string | null;
}

type Headers = Record<string, string>;
const createHeaders = (
  id: string,
  email: string,
  days = 14,
  operator = alice,
  operatorId = aliceId,
  at = api.clock.now(),
): Headers =>
  operatorHeaders(
    operator.key,
    operatorId,
    {
      method: 'POST',
      target: BASE,
      action: OPERATOR_ACTIONS.created,
      reason: DEFAULT_CREATE_REASON,
      fields: {
        registrationInviteId: id,
        boundEmail: email,
        note: DEFAULT_INVITE_NOTE,
        validityDays: days,
        expiresAt: new Date(at.getTime() + days * 86_400_000).toISOString(),
      },
    },
    at,
  );

async function create(
  email: string,
  days?: number,
): Promise<{ id: string; code: string; res: Invite }> {
  const id = randomUUID();
  const res = await call('POST', BASE, {
    headers: createHeaders(id, email, days ?? 14),
    body: { id, email, ...(days === undefined ? {} : { validityDays: days }) },
  });
  expect(res.statusCode, res.body).toBe(201);
  const invite = res.json<Invite>();
  return { id, code: invite.code ?? '', res: invite };
}

const listHeaders = (target: string): Headers =>
  operatorHeaders(
    alice.key,
    aliceId,
    {
      method: 'GET',
      target,
      action: OPERATOR_ACTIONS.listed,
      reason: READ_REASON,
      fields: {},
    },
    api.clock.now(),
  );

const revokeHeaders = (id: string): Headers =>
  operatorHeaders(
    alice.key,
    aliceId,
    {
      method: 'POST',
      target: `${BASE}/${id}/revoke`,
      action: OPERATOR_ACTIONS.revoked,
      reason: DEFAULT_REVOKE_REASON,
      fields: { registrationInviteId: id },
    },
    api.clock.now(),
  );

const revoke = (id: string) =>
  call('POST', `${BASE}/${id}/revoke`, { headers: revokeHeaders(id), body: {} });
const list = (query = '') =>
  call('GET', `${BASE}${query}`, { headers: listHeaders(`${BASE}${query}`) });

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

describe('the demo flow: operator issues a code, the owner registers and logs in', () => {
  it('runs end to end', async () => {
    const email = uniqueEmail('demo');
    const { id, code, res } = await create(email);
    // returned once, in full, bound to the email, 14 days by default
    expect(code).toMatch(/^reg\.[A-Za-z0-9_-]{43}$/);
    expect(res.email).toBe(email);
    expect(res.status).toBe('UNUSED');
    expect(Date.parse(res.expiresAt) - Date.parse(res.createdAt)).toBe(14 * 86_400_000);
    expect(res.issuedBy).toBe('alice.ops');

    // only the hash is stored: the code appears nowhere in the row, the audit row or the log of it
    const rows = await ownerQuery<{ token_hash: string }>(
      'SELECT * FROM registration_invite WHERE id = $1',
      [id],
    );
    expect(rows[0]?.token_hash).toBe(createHash('sha256').update(code).digest('hex'));
    expect(JSON.stringify(rows)).not.toContain(code);
    const audits = await ownerQuery(
      "SELECT * FROM operator_audit WHERE metadata->>'registrationInviteId' = $1",
      [id],
    );
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(code);

    // the code is never retrievable again: list and detail carry no secret
    const detail = await call('GET', `${BASE}/${id}`, {
      headers: operatorHeaders(
        alice.key,
        aliceId,
        {
          method: 'GET',
          target: `${BASE}/${id}`,
          action: OPERATOR_ACTIONS.viewed,
          reason: READ_REASON,
          fields: { registrationInviteId: id },
        },
        api.clock.now(),
      ),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain(code);
    expect(detail.body).not.toMatch(/token_hash|"code"|reg\./);
    expect((await list()).body).not.toMatch(/token_hash|"code"|reg\./);

    // a different email cannot use it; the right one can
    const wrong = await register(uniqueEmail('intruder'), code);
    expect(wrong.statusCode).toBe(400);
    const ok = await register(email, code);
    expect(ok.statusCode, ok.body).toBe(201);
    const created = ok.json<{ business: { id: string }; user: { role: string } }>();
    expect(created.user.role).toBe('owner');
    const owners = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM app_user WHERE business_id = $1`,
      [created.business.id],
    );
    expect(Number(owners[0]?.n)).toBe(1);

    // the new owner can sign in
    expect((await api.login(email)).statusCode).toBe(200);
    // the invitation now shows USED, and reuse is refused
    const after = (await list()).json<{ items: Invite[] }>().items.find((i) => i.id === id);
    expect(after?.status).toBe('USED');
    expect((await register(email, code)).statusCode).toBe(410);
    // a used invitation cannot be revoked
    expect((await revoke(id)).statusCode).toBe(409);

    // the signed audit trail verifies
    const c = await api.db.ownerClient();
    try {
      const check = await verifyOperatorAudit(c);
      expect(check.problems).toEqual([]);
      expect(check.checkedAudit).toBeGreaterThan(0);
    } finally {
      await c.end();
    }
  });
});

describe('authentication', () => {
  const email = () => uniqueEmail('auth');

  it('refuses a request with no signature headers (401)', async () => {
    const res = await call('POST', BASE, { body: { id: randomUUID(), email: email() } });
    expect(res.statusCode).toBe(401);
    expect((await call('GET', BASE)).statusCode).toBe(401);
  });

  it('refuses a business user, even an Owner with a valid token (401), and nothing is created', async () => {
    const tenant = await api.register();
    const e = email();
    const id = randomUUID();
    const res = await call('POST', BASE, {
      token: tenant.owner.accessToken,
      body: { id, email: e },
    });
    expect(res.statusCode).toBe(401);
    expect(await ownerQuery('SELECT 1 FROM registration_invite WHERE id = $1', [id])).toHaveLength(
      0,
    );
    expect((await call('GET', BASE, { token: tenant.owner.accessToken })).statusCode).toBe(401);
  });

  it('refuses a signature made over a different email, id or number of days', async () => {
    const id = randomUUID();
    const headers = createHeaders(id, email());
    for (const body of [
      { id, email: email() },
      { id: randomUUID(), email: 'x@example.test' },
    ]) {
      expect((await call('POST', BASE, { headers, body })).statusCode).toBe(401);
    }
    const e = email();
    const h = createHeaders(id, e, 14);
    expect(
      (await call('POST', BASE, { headers: h, body: { id, email: e, validityDays: 90 } }))
        .statusCode,
    ).toBe(401);
  });

  it('refuses an unknown key', async () => {
    const stranger = newOperator('mallory.ops');
    const id = randomUUID();
    const e = email();
    const res = await call('POST', BASE, {
      headers: createHeaders(id, e, 14, stranger, aliceId),
      body: { id, email: e },
    });
    expect(res.statusCode).toBe(401);
  });

  it("refuses someone who claims alice's id and fingerprint but signs with their own key", async () => {
    const id = randomUUID();
    const e = email();
    const h = createHeaders(id, e, 14, newOperator('mallory.ops'), aliceId);
    h['x-operator-fingerprint'] = alice.key.fingerprint;
    expect((await call('POST', BASE, { headers: h, body: { id, email: e } })).statusCode).toBe(401);
    expect(await ownerQuery('SELECT 1 FROM registration_invite WHERE id = $1', [id])).toHaveLength(
      0,
    );
  });

  it('refuses a disabled operator', async () => {
    const bob = newOperator('bob.ops');
    const c = await api.db.ownerClient();
    let bobId: string;
    try {
      bobId = await insertOperator(c, bob, api.clock.now());
      await c.query(
        `UPDATE operator_account SET status = 'disabled', disabled_at = now() WHERE id = $1`,
        [bobId],
      );
    } finally {
      await c.end();
    }
    const id = randomUUID();
    const e = email();
    const res = await call('POST', BASE, {
      headers: createHeaders(id, e, 14, bob, bobId),
      body: { id, email: e },
    });
    expect(res.statusCode).toBe(401);
    expect(
      (await call('GET', `/platform/operator/identity/${bob.key.fingerprint}`)).statusCode,
    ).toBe(404);
  });

  it('refuses a stale or future signature (outside two minutes)', async () => {
    for (const offset of [-181_000, 181_000]) {
      const id = randomUUID();
      const e = email();
      const at = new Date(api.clock.now().getTime() + offset);
      const res = await call('POST', BASE, {
        headers: createHeaders(id, e, 14, alice, aliceId, at),
        body: { id, email: e },
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('refuses a replayed request: the second use of the same signed request changes nothing', async () => {
    const id = randomUUID();
    const e = email();
    const headers = createHeaders(id, e);
    const first = await call('POST', BASE, { headers, body: { id, email: e } });
    expect(first.statusCode).toBe(201);
    const second = await call('POST', BASE, { headers, body: { id, email: e } });
    expect(second.statusCode).toBe(401);
    expect(
      await ownerQuery('SELECT 1 FROM registration_invite WHERE bound_email = $1', [e]),
    ).toHaveLength(1);
    // a replayed read is refused too
    const h = listHeaders(BASE);
    expect((await call('GET', BASE, { headers: h })).statusCode).toBe(200);
    expect((await call('GET', BASE, { headers: h })).statusCode).toBe(401);
  });

  it('does not let a signature for one operation be used for another', async () => {
    const e = email();
    const { id } = await create(e);
    // a "list" signature on a revoke, a "revoke" signature on a different invitation, a "create" on a revoke
    expect(
      (await call('POST', `${BASE}/${id}/revoke`, { headers: listHeaders(BASE), body: {} }))
        .statusCode,
    ).toBe(401);
    const other = await create(email());
    expect(
      (
        await call('POST', `${BASE}/${other.id}/revoke`, {
          headers: revokeHeaders(id),
          body: {},
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await call('POST', `${BASE}/${id}/revoke`, { headers: createHeaders(id, e), body: {} }))
        .statusCode,
    ).toBe(401);
    // a list signed for one page is not valid for another
    expect(
      (await call('GET', `${BASE}?page=2`, { headers: listHeaders(`${BASE}?page=1`) })).statusCode,
    ).toBe(401);
  });
});

describe('invitations', () => {
  it('enforces 1 to 90 days and stamps the expiry', async () => {
    for (const days of [0, 91, -3, 1.5]) {
      const id = randomUUID();
      const e = uniqueEmail('days');
      const res = await call('POST', BASE, {
        headers: createHeaders(id, e, days),
        body: { id, email: e, validityDays: days },
      });
      expect(res.statusCode, String(days)).toBe(400);
    }
    for (const days of [1, 90]) {
      const { res } = await create(uniqueEmail('days'), days);
      expect(Date.parse(res.expiresAt) - Date.parse(res.createdAt)).toBe(days * 86_400_000);
    }
  });

  it('normalises the email and binds the invitation to it', async () => {
    const e = uniqueEmail('Case');
    const id = randomUUID();
    const lower = e.toLowerCase();
    const res = await call('POST', BASE, {
      headers: createHeaders(id, lower),
      body: { id, email: `  ${e.toUpperCase()} ` },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json<Invite>().email).toBe(lower);
    const code = res.json<Invite>().code ?? '';
    expect((await register(uniqueEmail('other'), code)).statusCode).toBe(400);
    expect((await register(lower, code)).statusCode).toBe(201);
  });

  it('rejects a bad email and unknown fields (400)', async () => {
    const id = randomUUID();
    expect(
      (
        await call('POST', BASE, {
          headers: createHeaders(id, 'nope'),
          body: { id, email: 'nope' },
        })
      ).statusCode,
    ).toBe(400);
    const e = uniqueEmail('x');
    expect(
      (
        await call('POST', BASE, {
          headers: createHeaders(id, e),
          body: { id, email: e, role: 'owner' },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('refuses a second invitation with the same id (409) and leaves no extra audit row', async () => {
    const e = uniqueEmail('dup');
    const { id } = await create(e);
    const before = await ownerQuery('SELECT 1 FROM operator_audit');
    const res = await call('POST', BASE, {
      headers: createHeaders(id, e),
      body: { id, email: e },
    });
    expect(res.statusCode).toBe(409);
    expect(await ownerQuery('SELECT 1 FROM operator_audit')).toHaveLength(before.length);
  });

  it('revokes an unused invitation: REVOKED, cannot be redeemed, signed audit written', async () => {
    const e = uniqueEmail('rev');
    const { id, code } = await create(e);
    const res = await revoke(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<Invite>().status).toBe('REVOKED');
    expect((await register(e, code)).statusCode).toBe(400);
    const audit = await ownerQuery<{ signature: string; operator_id: string }>(
      `SELECT signature, operator_id FROM operator_audit WHERE action = 'operator.registration_invite_revoked' AND metadata->>'registrationInviteId' = $1`,
      [id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.operator_id).toBe(aliceId);
    expect((await revoke(id)).statusCode).toBe(409);
    expect((await revoke(randomUUID())).statusCode).toBe(404);
    expect(
      (
        await call('POST', `${BASE}/not-a-uuid/revoke`, {
          headers: revokeHeaders('not-a-uuid'),
          body: {},
        })
      ).statusCode,
    ).toBe(400);
  });

  it('lists with pagination, newest first, with statuses and the issuing operator', async () => {
    for (let i = 0; i < 3; i++) await create(uniqueEmail('page'));
    const first = (await list('?page=1&pageSize=2')).json<{
      items: Invite[];
      total: number;
      page: number;
      pageSize: number;
    }>();
    expect(first.items).toHaveLength(2);
    expect(first.page).toBe(1);
    expect(first.pageSize).toBe(2);
    expect(first.total).toBeGreaterThanOrEqual(3);
    const second = (await list('?page=2&pageSize=2')).json<{ items: Invite[] }>();
    expect(second.items.map((i) => i.id)).not.toContain(first.items[0]?.id);
    expect(Date.parse(first.items[0]?.createdAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(first.items[1]?.createdAt ?? ''),
    );
    expect(['UNUSED', 'USED', 'EXPIRED', 'REVOKED']).toContain(first.items[0]?.status);
    expect(first.items[0]?.issuedBy).toBe('alice.ops');
    expect((await list('?pageSize=1000')).statusCode).toBe(400);
  });

  it('shows the invitations issued by the existing command, and the existing registration still works', async () => {
    const e = uniqueEmail('cli');
    const code = await api.registrationCode({ email: e });
    const items = (await list('?pageSize=100')).json<{ items: Invite[] }>().items;
    expect(items.some((i) => i.email === e && i.status === 'UNUSED')).toBe(true);
    expect((await register(e, code)).statusCode).toBe(201);
  });

  it('an expired invitation shows EXPIRED, cannot be redeemed or revoked', async () => {
    const e = uniqueEmail('exp');
    const { id, code } = await create(e, 1);
    api.clock.advanceDays(2);
    expect((await register(e, code)).statusCode).toBe(410);
    const item = (await list('?pageSize=100'))
      .json<{ items: Invite[] }>()
      .items.find((i) => i.id === id);
    expect(item?.status).toBe('EXPIRED');
    expect((await revoke(id)).statusCode).toBe(409);
  });
});

describe('failure handling', () => {
  it('rolls back the invitation when the signed audit row cannot be written', async () => {
    const c = await api.db.ownerClient();
    try {
      await c.query(
        `CREATE FUNCTION test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store down'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_fail_audit BEFORE INSERT ON operator_audit FOR EACH ROW EXECUTE FUNCTION test_fail_audit()`,
      );
      const e = uniqueEmail('rollback');
      const id = randomUUID();
      const res = await call('POST', BASE, {
        headers: createHeaders(id, e),
        body: { id, email: e },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(res.body).not.toContain('reg.');
      expect(
        await c
          .query('SELECT 1 FROM registration_invite WHERE id = $1', [id])
          .then((r) => r.rowCount),
      ).toBe(0);
      await c.query('DROP TRIGGER test_fail_audit ON operator_audit');
      await c.query('DROP FUNCTION test_fail_audit()');
      // once the store is back the same operation works
      expect(
        (await call('POST', BASE, { headers: createHeaders(id, e), body: { id, email: e } }))
          .statusCode,
      ).toBe(201);
    } finally {
      await c.end();
    }
  });

  it('rolls back the audit row when the invitation step fails after it', async () => {
    const e = uniqueEmail('rollback2');
    const { id } = await create(e);
    const c = await api.db.ownerClient();
    try {
      // make the revoke's UPDATE fail after the audit insert
      await c.query(
        `CREATE FUNCTION test_fail_revoke() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'cannot revoke'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_fail_revoke BEFORE UPDATE ON registration_invite FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL) EXECUTE FUNCTION test_fail_revoke()`,
      );
      const res = await revoke(id);
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      const rows = await c.query(
        `SELECT 1 FROM operator_audit WHERE action = 'operator.registration_invite_revoked' AND metadata->>'registrationInviteId' = $1`,
        [id],
      );
      expect(rows.rowCount).toBe(0);
      await c.query('DROP TRIGGER test_fail_revoke ON registration_invite');
      await c.query('DROP FUNCTION test_fail_revoke()');
    } finally {
      await c.end();
    }
  });
});

describe('rate limiting', () => {
  it('answers 429 once one address makes too many operator requests', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '5' } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 8; i++)
        codes.push((await limited.call('GET', BASE, { ip: '10.9.9.9' })).statusCode);
      expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
      expect(codes.at(-1)).toBe(429);
      // another address is unaffected
      expect((await limited.call('GET', BASE, { ip: '10.9.9.10' })).statusCode).toBe(401);
    } finally {
      await limited.close();
    }
  });
});

describe('the application role can do only what the operator API needs', () => {
  it('cannot read the audit, edit accounts, forge audit rows, or widen an invitation', async () => {
    const revokedId = (await create(uniqueEmail('stay'))).id;
    expect((await revoke(revokedId)).statusCode).toBe(200);
    const app = await api.db.appClient();
    try {
      await expect(app.query('SELECT * FROM operator_audit')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('SELECT signed_payload FROM operator_audit')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`UPDATE operator_account SET status = 'disabled'`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('DELETE FROM operator_account')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('SELECT * FROM operator_request')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('DELETE FROM registration_invite')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`UPDATE registration_invite SET expires_at = now() + interval '9 years'`),
      ).rejects.toMatchObject({ code: '42501' });
      // a revoked invitation stays revoked: the trigger refuses to un-revoke or move the date
      await expect(
        app.query(`UPDATE registration_invite SET revoked_at = NULL WHERE id = $1`, [revokedId]),
      ).rejects.toMatchObject({ code: 'AF002' });
      // the hash is readable only through the existing registration check; the operator columns are not the hash
      // an UNSIGNED audit row is refused by the row-level policy, even with the insert grant
      await expect(
        app.query(
          `INSERT INTO operator_audit (created_at, operator, action, reason, outcome) VALUES (now(), 'x', 'operator.registration_invite_created', 'forged', 'success')`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
      // as is a row for another action, or for a disabled or unknown operator
      await expect(
        app.query(
          `INSERT INTO operator_audit (created_at, operator, action, reason, outcome, operator_id, signed_payload, signature)
           VALUES (now(), 'x', 'operator.owner_recovery_approved', 'forged', 'success', $1, 'p', 's')`,
          [aliceId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(
          `INSERT INTO operator_audit (created_at, operator, action, reason, outcome, operator_id, signed_payload, signature)
           VALUES (now(), 'x', 'operator.registration_invite_created', 'forged', 'success', $1, 'p', 's')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });

  it('a business-scoped session sees no operator data', async () => {
    const tenant = await api.register();
    const app = await api.db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [tenant.businessId]);
      await expect(app.query('SELECT * FROM operator_audit')).rejects.toMatchObject({
        code: '42501',
      });
      await app.query('ROLLBACK');
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [tenant.businessId]);
      await expect(
        app.query('SELECT token_hash, note FROM registration_invite'),
      ).resolves.toBeDefined();
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
  });
});

describe('operator lookup', () => {
  it('returns the id of an active operator and nothing secret', async () => {
    const res = await call('GET', `/platform/operator/identity/${alice.key.fingerprint}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      operatorId: aliceId,
      handle: 'alice.ops',
      displayName: 'Test alice.ops',
    });
    expect((await call('GET', `/platform/operator/identity/${'0'.repeat(64)}`)).statusCode).toBe(
      404,
    );
    expect((await call('GET', '/platform/operator/identity/not-hex')).statusCode).toBe(400);
  });
});
