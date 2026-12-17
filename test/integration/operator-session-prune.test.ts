import { randomBytes } from 'node:crypto';
import type { ClientBase } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  parsePruneDays,
  pruneOperatorSessions,
  verifyOperatorAudit,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { startApi, type Api } from '../support/api.js';
import { insertOperator, newOperator, type TestOperator } from '../support/operators.js';
import { BASE, firstSignIn, opHeaders, provisionWebOperator } from '../support/operator-web.js';

/**
 * D-073: `operator sessions prune`. A signed command that removes dashboard sessions dead for longer than a
 * retention period the person supplies. Dry run unless apply; live sessions are never touched; counts only.
 */
let api: Api;
let operator: TestOperator & { id: string };
const DAY = 86_400_000;

beforeAll(async () => {
  api = await startApi();
  const c = await api.db.ownerClient();
  try {
    const op = newOperator(`prune.op${randomBytes(2).toString('hex')}`);
    operator = { ...op, id: await insertOperator(c, op, api.clock.now()) };
  } finally {
    await c.end();
  }
});
afterAll(async () => {
  await api.close();
});

const ctxOf = (c: ClientBase, op: TestOperator = operator): OperatorContext => ({
  client: c,
  origin: 'test-host',
  now: () => api.clock.now(),
  key: op.key,
});

async function withDb<T>(fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const c = await api.db.ownerClient();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Inserts a session row with explicit times (relative to the fake clock's now, in ms); returns its token hash. */
async function session(
  c: ClientBase,
  spec: { expiresIn: number; idleIn?: number; revokedAgo?: number | null; stage?: string },
): Promise<string> {
  const now = api.clock.now().getTime();
  const hash = randomBytes(32).toString('hex');
  const expires = new Date(now + spec.expiresIn);
  const idle = new Date(now + (spec.idleIn ?? spec.expiresIn));
  await c.query(
    `INSERT INTO operator_session (operator_id, token_hash, stage, created_at, expires_at, idle_expires_at, last_seen_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $4, $7)`,
    [
      operator.id,
      hash,
      spec.stage ?? 'active',
      new Date(now - 200 * DAY),
      expires,
      idle,
      spec.revokedAgo === undefined || spec.revokedAgo === null
        ? null
        : new Date(now - spec.revokedAgo),
    ],
  );
  return hash;
}

const hashes = async (c: ClientBase): Promise<Set<string>> =>
  new Set(
    (await c.query<{ token_hash: string }>('SELECT token_hash FROM operator_session')).rows.map(
      (r) => r.token_hash,
    ),
  );

async function clearSessions(c: ClientBase) {
  await c.query('DELETE FROM operator_session');
}

describe('the retention period is always supplied', () => {
  it('has no default: missing, malformed and out-of-range values are refused', () => {
    for (const bad of [
      undefined,
      '',
      'abc',
      '0',
      '-5',
      '1.5',
      '90days',
      '3651',
      '99999999999999999999',
    ]) {
      expect(() => parsePruneDays(bad), String(bad)).toThrow(/older-than-days/);
    }
    expect(parsePruneDays('90')).toBe(90);
    expect(parsePruneDays(' 1 ')).toBe(1);
    expect(parsePruneDays('3650')).toBe(3650);
  });

  it('the command itself refuses an invalid period and deletes nothing', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      await session(c, { expiresIn: -400 * DAY });
      await expect(
        pruneOperatorSessions(ctxOf(c), { olderThanDays: 0, apply: true }),
      ).rejects.toThrow(/older-than-days/);
      expect((await hashes(c)).size).toBe(1);
    });
  });
});

describe('what is eligible', () => {
  it('deletes only revoked or expired sessions strictly older than the period; live ones never', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      const keep = new Set<string>();
      const gone = new Set<string>();
      // live: an active session, and a pending one still within its window
      keep.add(await session(c, { expiresIn: 8 * 3_600_000, idleIn: 10 * 60_000 }));
      keep.add(await session(c, { expiresIn: 4 * 60_000, stage: 'mfa_required' }));
      // dead, but recently (10 days)
      keep.add(await session(c, { expiresIn: -10 * DAY }));
      keep.add(await session(c, { expiresIn: 8 * 3_600_000, idleIn: -10 * DAY, revokedAgo: null }));
      // revoked recently, even though its expiry is far in the future
      keep.add(await session(c, { expiresIn: 8 * 3_600_000, revokedAgo: 10 * DAY }));
      // exactly 90 days and just inside: not "older than 90 days"
      keep.add(await session(c, { expiresIn: -90 * DAY }));
      keep.add(await session(c, { expiresIn: -(90 * DAY - 1000) }));
      // dead for longer than 90 days: expired, idle-expired, revoked, pending
      gone.add(await session(c, { expiresIn: -(90 * DAY + 1000) }));
      gone.add(await session(c, { expiresIn: -100 * DAY }));
      gone.add(await session(c, { expiresIn: -50 * DAY, idleIn: -100 * DAY }));
      gone.add(await session(c, { expiresIn: 8 * 3_600_000, revokedAgo: 100 * DAY }));
      gone.add(await session(c, { expiresIn: -120 * DAY, stage: 'password_change' }));
      const total = keep.size + gone.size;

      // dry run (the default): counts only, nothing changes
      const dry = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: false });
      expect(dry).toMatchObject({
        mode: 'dry-run',
        olderThanDays: 90,
        eligible: gone.size,
        deleted: 0,
        totalSessions: total,
      });
      expect(dry.eligibleRevoked).toBe(1);
      expect(dry.liveSessions).toBe(2);
      expect(await hashes(c)).toEqual(new Set([...keep, ...gone]));

      // apply: exactly the eligible rows
      const done = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      expect(done).toMatchObject({ mode: 'applied', eligible: gone.size, deleted: gone.size });
      expect(await hashes(c)).toEqual(keep);

      // repeating it finds nothing more
      const again = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      expect(again).toMatchObject({ eligible: 0, deleted: 0 });
      expect((await hashes(c)).size).toBe(keep.size);
    });
  });

  it('a short period removes more dead sessions but still never a live one', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      const live = await session(c, { expiresIn: 8 * 3_600_000, idleIn: 5 * 60_000 });
      await session(c, { expiresIn: -2 * DAY });
      await session(c, { expiresIn: 8 * 3_600_000, revokedAgo: 3 * DAY });
      const r = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 1, apply: true });
      expect(r.deleted).toBe(2);
      expect(await hashes(c)).toEqual(new Set([live]));
    });
  });

  it('a real signed-in operator session survives a prune with a one-day period', async () => {
    const op = await firstSignIn(api, await provisionWebOperator(api), undefined, '10.61.0.1');
    await withDb(async (c) => {
      await pruneOperatorSessions(ctxOf(c), { olderThanDays: 1, apply: true });
    });
    const me = await api.call('GET', `${BASE}/me`, {
      headers: opHeaders(op.token),
      ip: '10.61.0.2',
    });
    expect(me.statusCode).toBe(200);
  });
});

describe('safety, audit and privacy', () => {
  it('returns counts only: no session id, hash, operator or address', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      const h = [
        await session(c, { expiresIn: -100 * DAY }),
        await session(c, { expiresIn: 3_600_000 }),
      ];
      const r = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      const text = JSON.stringify(r);
      for (const hash of h) expect(text).not.toContain(hash);
      expect(text).not.toContain(operator.id);
      expect(Object.keys(r).sort()).toEqual(
        [
          'cutoff',
          'deleted',
          'eligible',
          'eligibleRevoked',
          'liveSessions',
          'mode',
          'olderThanDays',
          'totalSessions',
        ].sort(),
      );
      expect(
        Object.values(r).every(
          (v) => typeof v === 'number' || typeof v === 'string' || v instanceof Date,
        ),
      ).toBe(true);
    });
  });

  it('is recorded in the signed audit (dry run and apply), with counts only, and the audit still verifies', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      await session(c, { expiresIn: -100 * DAY });
      await session(c, { expiresIn: 3_600_000 });
      const known = async () =>
        new Set(
          (
            await c.query<{ id: string }>(
              "SELECT id FROM operator_audit WHERE action IN ('operator.sessions_prune_dry_run', 'operator.sessions_pruned')",
            )
          ).rows.map((r) => r.id),
        );
      const before = await known();
      await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: false });
      await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      // the two rows this test just caused (the fake clock stamps every row alike, so compare by id)
      const fresh = [...(await known())].filter((id) => !before.has(id));
      expect(fresh).toHaveLength(2);
      const rows = (
        await c.query<{
          action: string;
          operator_id: string;
          signature: string | null;
          metadata: Record<string, unknown>;
        }>(
          `SELECT action, operator_id, signature, metadata FROM operator_audit WHERE id = ANY($1::uuid[])`,
          [fresh],
        )
      ).rows;
      expect(rows.map((r) => r.action).sort()).toEqual([
        'operator.sessions_prune_dry_run',
        'operator.sessions_pruned',
      ]);
      for (const r of rows) {
        expect(r.operator_id).toBe(operator.id);
        expect(r.signature).toBeTruthy();
        expect(Object.keys(r.metadata).sort()).toEqual(
          [
            'cutoff',
            'deleted',
            'eligible',
            'eligibleRevoked',
            'liveSessions',
            'olderThanDays',
          ].sort(),
        );
      }
      expect(rows.find((r) => r.action === 'operator.sessions_pruned')?.metadata).toMatchObject({
        olderThanDays: 90,
        eligible: 1,
        deleted: 1,
      });
      expect(
        rows.find((r) => r.action === 'operator.sessions_prune_dry_run')?.metadata,
      ).toMatchObject({ eligible: 1, deleted: 0 });
      expect((await verifyOperatorAudit(c)).problems).toEqual([]);
    });
  });

  it('needs an authenticated, active operator; a stranger deletes nothing', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      await session(c, { expiresIn: -100 * DAY });
      const stranger = newOperator('prune.stranger');
      await expect(
        pruneOperatorSessions(ctxOf(c, stranger), { olderThanDays: 90, apply: true }),
      ).rejects.toThrow(/does not belong to an active operator/);
      expect((await hashes(c)).size).toBe(1);
      await c.query(
        `UPDATE operator_account SET status = 'disabled', disabled_at = now() WHERE id = $1`,
        [operator.id],
      );
      try {
        await expect(
          pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true }),
        ).rejects.toThrow(/does not belong to an active operator/);
      } finally {
        // a disabled operator cannot be re-enabled by design: give the remaining tests a fresh one
        const fresh = newOperator(`prune.op${randomBytes(2).toString('hex')}`);
        operator = { ...fresh, id: await insertOperator(c, fresh, api.clock.now()) };
      }
      expect((await hashes(c)).size).toBe(1);
    });
  });

  it('touches nothing but dead sessions: other operator tables are unchanged', async () => {
    await withDb(async (c) => {
      await clearSessions(c);
      await session(c, { expiresIn: -100 * DAY });
      const count = async (t: string) =>
        Number((await c.query<{ n: string }>(`SELECT count(*) n FROM ${t}`)).rows[0]?.n);
      const before = {
        cred: await count('operator_credential'),
        acct: await count('operator_account'),
        inv: await count('registration_invite'),
        req: await count('operator_request'),
      };
      await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      expect({
        cred: await count('operator_credential'),
        acct: await count('operator_account'),
        inv: await count('registration_invite'),
        req: await count('operator_request'),
      }).toEqual(before);
    });
  });

  it('the application still cannot delete operator sessions itself', async () => {
    const app = await api.db.appClient();
    try {
      await expect(app.query('DELETE FROM operator_session')).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query('TRUNCATE operator_session')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
  });
});
