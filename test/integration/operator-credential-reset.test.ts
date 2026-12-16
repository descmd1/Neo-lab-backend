import { randomUUID } from 'node:crypto';
import type { ClientBase } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveCredentialReset,
  claimCredentialReset,
  decideRequest,
  disableOperator,
  requestCredentialReset,
  setOperatorCredentials,
  verifyOperatorAudit,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { startApi, type Api } from '../support/api.js';
import { insertOperator, newOperator, type TestOperator } from '../support/operators.js';
import { BASE, firstSignIn, opHeaders, provisionWebOperator } from '../support/operator-web.js';

/**
 * D-072: resetting an operator's dashboard credentials needs two distinct, independently authenticated
 * operators (request, then a DIFFERENT operator approves), and then the TARGET claims it once with their own
 * key. Nobody but the target ever sees the temporary password.
 */
let api: Api;
let passwords: PasswordService;
let n = 0;

beforeAll(async () => {
  api = await startApi();
  passwords = new PasswordService(api.config);
});
afterAll(async () => {
  await api.close();
});

async function operator(c: ClientBase, label: string): Promise<TestOperator & { id: string }> {
  const op = newOperator(
    `rs.${label}${(n++).toString(36)}${Math.random().toString(36).slice(2, 6)}`,
  );
  return { ...op, id: await insertOperator(c, op, api.clock.now()) };
}

const ctxOf = (c: ClientBase, op: TestOperator): OperatorContext => ({
  client: c,
  origin: 'test-host',
  now: () => api.clock.now(),
  key: op.key,
  hashPassword: (p) => passwords.hash(p),
});

async function withDb<T>(fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const c = await api.db.ownerClient();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const request = (c: ClientBase, by: TestOperator, handle: string) =>
  requestCredentialReset(ctxOf(c, by), {
    handle,
    channel: 'video call, recognised their face',
    reason: 'lost authenticator',
  });

describe('set-credentials is only for your own first sign-in', () => {
  it('refuses credentials for another operator and a reset of existing credentials', async () => {
    await withDb(async (c) => {
      const a = await operator(c, 'a');
      const b = await operator(c, 'b');
      await expect(
        setOperatorCredentials(ctxOf(c, a), {
          handle: b.handle,
          email: `${b.handle}@ops.example.test`,
          reason: 'x',
        }),
      ).rejects.toThrow(/only for your own first sign-in/);
      // first time for yourself works once, a second time needs two operators
      await setOperatorCredentials(ctxOf(c, a), {
        handle: a.handle,
        email: `${a.handle}@ops.example.test`,
        reason: 'first',
      });
      await expect(
        setOperatorCredentials(ctxOf(c, a), {
          handle: a.handle,
          email: `${a.handle}@ops.example.test`,
          reason: 'again',
        }),
      ).rejects.toThrow(/already have dashboard credentials/);
    });
  });
});

describe('two-person credential reset', () => {
  it('request by A, approval by a different B, claim by the target: sessions ended, MFA cleared, signed audit', async () => {
    const target = await firstSignIn(api, await provisionWebOperator(api), undefined, '10.40.0.1');
    await withDb(async (c) => {
      const a = await operator(c, 'req');
      const b = await operator(c, 'app');
      expect(
        (await api.call('GET', `${BASE}/me`, { headers: opHeaders(target.token), ip: '10.40.0.2' }))
          .statusCode,
      ).toBe(200);

      const req = await request(c, a, target.handle);
      expect(req.otherActiveOperators).toBeGreaterThanOrEqual(1);
      // nothing has changed yet: the old password still works and the session is alive
      expect(
        (await api.call('GET', `${BASE}/me`, { headers: opHeaders(target.token), ip: '10.40.0.3' }))
          .statusCode,
      ).toBe(200);
      const [pending] = (
        await c.query<{ status: string }>('SELECT status FROM operator_request WHERE id = $1', [
          req.requestId,
        ])
      ).rows;
      expect(pending?.status).toBe('pending');

      const approved = await approveCredentialReset(ctxOf(c, b), {
        requestId: req.requestId,
        note: 'confirmed on the call',
      });
      expect(approved.targetHandle).toBe(target.handle);
      // approval alone still changes nothing and reveals no password
      expect(
        (await api.call('GET', `${BASE}/me`, { headers: opHeaders(target.token), ip: '10.40.0.4' }))
          .statusCode,
      ).toBe(200);

      const claimed = await claimCredentialReset(ctxOf(c, target.key), {
        requestId: req.requestId,
      });
      expect(claimed.temporaryPassword).toMatch(/^Tmp-/);
      expect(claimed).toMatchObject({ requestedBy: a.handle, approvedBy: b.handle });

      // the target's existing sessions are gone, the old password and authenticator no longer work
      expect(
        (await api.call('GET', `${BASE}/me`, { headers: opHeaders(target.token), ip: '10.40.0.5' }))
          .statusCode,
      ).toBe(401);
      const old = await api.call('POST', `${BASE}/auth/login`, {
        body: { email: target.email, password: target.password },
        ip: '10.40.0.6',
      });
      expect(old.statusCode).toBe(401);
      const fresh = await api.call('POST', `${BASE}/auth/login`, {
        body: { email: target.email, password: claimed.temporaryPassword },
        ip: '10.40.0.7',
      });
      expect(fresh.json<{ status: string }>().status).toBe('password_change_required');
      const [cred] = (
        await c.query<{ totp_enrolled_at: Date | null; n: number }>(
          'SELECT totp_enrolled_at, cardinality(recovery_code_hashes) n FROM operator_credential WHERE operator_id = $1',
          [target.operatorId],
        )
      ).rows;
      expect(cred).toEqual({ totp_enrolled_at: null, n: 0 });

      // both operators are on the record: the request (A), the approval (B, with A as co-operator), the claim (target, with B)
      const rows = (
        await c.query<{
          action: string;
          operator_id: string;
          co_operator_id: string | null;
          signature: string | null;
          request_id: string | null;
        }>(
          'SELECT action, operator_id, co_operator_id, signature, request_id FROM operator_audit WHERE request_id = $1 ORDER BY created_at, action',
          [req.requestId],
        )
      ).rows;
      const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
      expect(byAction['operator.credential_reset_requested']).toMatchObject({
        operator_id: a.id,
        co_operator_id: null,
      });
      expect(byAction['operator.credential_reset_approved']).toMatchObject({
        operator_id: b.id,
        co_operator_id: a.id,
      });
      expect(byAction['operator.credentials_reset_claimed']).toMatchObject({
        operator_id: target.operatorId,
        co_operator_id: b.id,
      });
      for (const r of rows) expect(r.signature, r.action).toBeTruthy();
      const [row] = (
        await c.query<{
          requester_id: string;
          decided_by: string;
          status: string;
          target_operator_id: string;
        }>(
          'SELECT requester_id, decided_by, status, target_operator_id FROM operator_request WHERE id = $1',
          [req.requestId],
        )
      ).rows;
      expect(row).toEqual({
        requester_id: a.id,
        decided_by: b.id,
        status: 'approved',
        target_operator_id: target.operatorId,
      });
      expect((await verifyOperatorAudit(c)).problems).toEqual([]);
      // the temporary password is in no audit row
      const all = JSON.stringify((await c.query('SELECT * FROM operator_audit')).rows);
      expect(all).not.toContain(claimed.temporaryPassword);
    });
  });

  it('the requester cannot approve their own request; a different operator can reject it', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'self');
      const b = await operator(c, 'other');
      const req = await request(c, a, target.handle);
      await expect(
        approveCredentialReset(ctxOf(c, a), { requestId: req.requestId, note: 'me' }),
      ).rejects.toThrow(/nobody can approve their own request/);
      const [still] = (
        await c.query<{ status: string }>('SELECT status FROM operator_request WHERE id = $1', [
          req.requestId,
        ])
      ).rows;
      expect(still?.status).toBe('pending');
      // the refusal is recorded, signed
      const refused = await c.query(
        `SELECT 1 FROM operator_audit WHERE action = 'operator.credential_reset_approval_refused' AND request_id = $1 AND operator_id = $2`,
        [req.requestId, a.id],
      );
      expect(refused.rowCount).toBe(1);
      await decideRequest(ctxOf(c, b), {
        requestId: req.requestId,
        decision: 'rejected',
        note: 'not verified',
      });
      await expect(
        approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'late' }),
      ).rejects.toThrow(/already rejected/);
      expect(
        (
          await c.query('SELECT 1 FROM operator_credential_reset WHERE request_id = $1', [
            req.requestId,
          ])
        ).rowCount,
      ).toBe(0);
    });
  });

  it('a disabled operator cannot approve, and a disabled requester invalidates the request', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'rq');
      const b = await operator(c, 'ap');
      const d = await operator(c, 'ok');
      const req = await request(c, a, target.handle);
      await disableOperator(ctxOf(c, d), { handle: b.handle, reason: 'lost laptop' });
      await expect(
        approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'x' }),
      ).rejects.toThrow(/does not belong to an active operator/);
      await disableOperator(ctxOf(c, d), { handle: a.handle, reason: 'left' });
      await expect(
        approveCredentialReset(ctxOf(c, d), { requestId: req.requestId, note: 'x' }),
      ).rejects.toThrow(/no longer an active operator/);
      expect(
        (
          await c.query('SELECT 1 FROM operator_credential_reset WHERE request_id = $1', [
            req.requestId,
          ])
        ).rowCount,
      ).toBe(0);
    });
  });

  it('an expired request cannot be approved', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'e1');
      const b = await operator(c, 'e2');
      const req = await request(c, a, target.handle);
      api.clock.advanceHours(25);
      await expect(
        approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'late' }),
      ).rejects.toThrow(/expired/);
    });
  });

  it('only the target can claim, only once, only after approval and before it expires', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'c1');
      const b = await operator(c, 'c2');
      const req = await request(c, a, target.handle);
      // not approved yet
      await expect(
        claimCredentialReset(ctxOf(c, target.key), {
          requestId: req.requestId,
          email: target.email,
        }),
      ).rejects.toThrow(/no approved credential reset/);
      await approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'ok' });
      // the requester and the approver cannot claim it: it belongs to the target
      await expect(claimCredentialReset(ctxOf(c, a), { requestId: req.requestId })).rejects.toThrow(
        /different operator/,
      );
      await expect(claimCredentialReset(ctxOf(c, b), { requestId: req.requestId })).rejects.toThrow(
        /different operator/,
      );
      const first = await claimCredentialReset(ctxOf(c, target.key), { requestId: req.requestId });
      expect(first.temporaryPassword).toBeTruthy();
      // replay: the same approved reset cannot be claimed again
      await expect(
        claimCredentialReset(ctxOf(c, target.key), { requestId: req.requestId }),
      ).rejects.toThrow(/already claimed/);
      const refusals = await c.query(
        `SELECT metadata->>'why' AS why FROM operator_audit WHERE action = 'operator.credentials_claim_refused' AND request_id = $1 ORDER BY created_at`,
        [req.requestId],
      );
      expect(refusals.rows.map((r: { why: string }) => r.why).sort()).toEqual(
        ['already_claimed', 'not_approved', 'not_target', 'not_target'].sort(),
      );
      // the claim window ends 24 hours after approval
      const t2 = await provisionWebOperator(api);
      const r2 = await request(c, a, t2.handle);
      await approveCredentialReset(ctxOf(c, b), { requestId: r2.requestId, note: 'ok' });
      api.clock.advanceHours(25);
      await expect(
        claimCredentialReset(ctxOf(c, t2.key), { requestId: r2.requestId }),
      ).rejects.toThrow(/claim window has passed/);
    });
  });

  it('can create the first credentials for an operator who has none, with the email chosen by the target', async () => {
    await withDb(async (c) => {
      const a = await operator(c, 'p1');
      const b = await operator(c, 'p2');
      const t = await operator(c, 'p3');
      const req = await request(c, a, t.handle);
      await approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'ok' });
      await expect(claimCredentialReset(ctxOf(c, t), { requestId: req.requestId })).rejects.toThrow(
        /pass --email/,
      );
      const email = `${t.handle}@ops.example.test`;
      const done = await claimCredentialReset(ctxOf(c, t), { requestId: req.requestId, email });
      const login = await api.call('POST', `${BASE}/auth/login`, {
        body: { email, password: done.temporaryPassword },
        ip: '10.40.1.1',
      });
      expect(login.json<{ status: string }>().status).toBe('password_change_required');
    });
  });

  it('an operator can ask for their own reset, but a different operator must approve it', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const b = await operator(c, 'sp');
      const req = await request(c, target.key, target.handle);
      await expect(
        approveCredentialReset(ctxOf(c, target.key), { requestId: req.requestId, note: 'me' }),
      ).rejects.toThrow(/nobody can approve their own request/);
      await approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'ok' });
      expect(
        (await claimCredentialReset(ctxOf(c, target.key), { requestId: req.requestId })).approvedBy,
      ).toBe(b.handle);
    });
  });

  it('refuses a second pending request for the same operator and an unknown target', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'd1');
      await request(c, a, target.handle);
      await expect(request(c, a, target.handle)).rejects.toThrow(/already pending/);
      await expect(request(c, a, 'nobody.ops')).rejects.toThrow(/No active operator/);
    });
  });
});

describe('the database enforces the two-person rule and keeps the resets away from the application', () => {
  it('refuses an approval by the requester even when written directly, and any later change of a claimed reset', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'db1');
      const b = await operator(c, 'db2');
      const req = await request(c, a, target.handle);
      await expect(
        c.query(
          `UPDATE operator_request SET status = 'approved', decided_by = requester_id, decided_at = now(), decision_payload = 'x', decision_signature = 'y' WHERE id = $1`,
          [req.requestId],
        ),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|AF002)$/) as string }); // the trigger or the CHECK, either refuses
      await approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'ok' });
      await claimCredentialReset(ctxOf(c, target.key), { requestId: req.requestId });
      await expect(
        c.query(`UPDATE operator_credential_reset SET claimed_at = NULL WHERE request_id = $1`, [
          req.requestId,
        ]),
      ).rejects.toMatchObject({ code: 'AF002' });
      await expect(c.query('DELETE FROM operator_credential_reset')).rejects.toMatchObject({
        code: 'AF002',
      });
      await expect(
        c.query(`UPDATE operator_request SET target_operator_id = $2 WHERE id = $1`, [
          req.requestId,
          a.id,
        ]),
      ).rejects.toMatchObject({ code: 'AF002' });
    });
  });

  it('a claimable reset cannot be invented: it needs an approved request for that operator', async () => {
    const target = await provisionWebOperator(api);
    await withDb(async (c) => {
      const a = await operator(c, 'inv1');
      const b = await operator(c, 'inv2');
      const insert = (requestId: string, targetId: string) =>
        c.query(
          `INSERT INTO operator_credential_reset (request_id, target_operator_id, approved_at, expires_at) VALUES ($1, $2, now(), now() + interval '1 day')`,
          [requestId, targetId],
        );
      const req = await request(c, a, target.handle);
      // still pending
      await expect(insert(req.requestId, target.operatorId)).rejects.toMatchObject({
        code: 'AF002',
      });
      await approveCredentialReset(ctxOf(c, b), { requestId: req.requestId, note: 'ok' });
      // approved, but for a different target than the request names
      await expect(
        c.query('DELETE FROM operator_credential_reset WHERE request_id = $1', [req.requestId]),
      ).rejects.toMatchObject({ code: 'AF002' });
      await expect(insert(req.requestId, a.id)).rejects.toMatchObject({
        code: expect.stringMatching(/^(AF002|23505)$/) as string,
      });
      // an unknown request id, and a request of another kind
      await expect(insert(randomUUID(), target.operatorId)).rejects.toMatchObject({
        code: expect.stringMatching(/^(AF002|23503)$/) as string,
      });
    });
  });

  it('the application role cannot read or write credential resets, and no route creates operators', async () => {
    const app = await api.db.appClient();
    try {
      await expect(app.query('SELECT 1 FROM operator_credential_reset')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(
          `INSERT INTO operator_credential_reset (request_id, target_operator_id, approved_at, expires_at) VALUES ($1, $1, now(), now() + interval '1 day')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        app.query(`INSERT INTO operator_request (kind) VALUES ('credential_reset')`),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
    // the operator routes are exactly the sign-in and invitation routes (rbac.test.ts); none creates an operator or a credential
    const res = await api.call('POST', `${BASE}/accounts`, {
      ip: '10.40.9.9',
      body: { handle: 'x', email: 'x@example.test' },
    });
    expect(res.statusCode).toBe(404);
  });
});
