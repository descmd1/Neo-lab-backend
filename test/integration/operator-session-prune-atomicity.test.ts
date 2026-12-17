import { randomBytes } from 'node:crypto';
import type { ClientBase } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pruneOperatorSessions, type OperatorContext } from '../../src/operator/commands.js';
import { startApi, type Api } from '../support/api.js';
import { insertOperator, newOperator, type TestOperator } from '../support/operators.js';

/**
 * D-073: the prune deletes sessions and writes its signed audit row in ONE transaction. If either step
 * fails, neither may be kept: a failed audit write must undo the deletion, and a failed deletion must not
 * leave a "pruned" success record behind. The failures are real database failures, raised by temporary
 * triggers created by the test; the production code is exercised unchanged.
 */
let api: Api;
let operator: TestOperator & { id: string };
const DAY = 86_400_000;

beforeAll(async () => {
  api = await startApi();
  const c = await api.db.ownerClient();
  try {
    const op = newOperator(`atomic.op${randomBytes(2).toString('hex')}`);
    operator = { ...op, id: await insertOperator(c, op, api.clock.now()) };
  } finally {
    await c.end();
  }
});
afterAll(async () => {
  await api.close();
});

const ctxOf = (c: ClientBase): OperatorContext => ({
  client: c,
  origin: 'test-host',
  now: () => api.clock.now(),
  key: operator.key,
});

async function withDb<T>(fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const c = await api.db.ownerClient();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** One live session and three that have been dead for more than 90 days (so a prune WOULD delete them). */
async function seed(c: ClientBase): Promise<void> {
  await c.query('DELETE FROM operator_session');
  const now = api.clock.now().getTime();
  const add = (expiresIn: number, idleIn: number, revokedAgo: number | null) =>
    c.query(
      `INSERT INTO operator_session (operator_id, token_hash, stage, created_at, expires_at, idle_expires_at, last_seen_at, revoked_at)
       VALUES ($1, $2, 'active', $3, $4, $5, $3, $6)`,
      [
        operator.id,
        randomBytes(32).toString('hex'),
        new Date(now - 300 * DAY),
        new Date(now + expiresIn),
        new Date(now + idleIn),
        revokedAgo === null ? null : new Date(now - revokedAgo),
      ],
    );
  await add(8 * 3_600_000, 600_000, null); // live
  await add(-100 * DAY, -100 * DAY, null); // expired long ago
  await add(-10 * DAY, -95 * DAY, null); // idle-expired long ago
  await add(8 * 3_600_000, 8 * 3_600_000, 100 * DAY); // revoked long ago
}

/** Every column of every session row, in a stable order: "intact" means identical, not merely the same count. */
async function snapshot(c: ClientBase): Promise<unknown[]> {
  return (
    await c.query<Record<string, unknown>>('SELECT * FROM operator_session ORDER BY token_hash')
  ).rows;
}

const prunedAuditIds = async (c: ClientBase): Promise<string[]> =>
  (
    await c.query<{ id: string }>(
      "SELECT id FROM operator_audit WHERE action = 'operator.sessions_pruned' ORDER BY id",
    )
  ).rows.map((r) => r.id);

describe('the prune is atomic: sessions and audit succeed or fail together', () => {
  it('when the audit row cannot be written, the deletion is rolled back', async () => {
    await withDb(async (c) => {
      await seed(c);
      const sessionsBefore = await snapshot(c);
      const auditBefore = await prunedAuditIds(c);
      expect(sessionsBefore).toHaveLength(4);

      await c.query(
        `CREATE OR REPLACE FUNCTION test_prune_audit_down() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'prune audit store down'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_prune_audit_down BEFORE INSERT ON operator_audit
           FOR EACH ROW WHEN (NEW.action = 'operator.sessions_pruned') EXECUTE FUNCTION test_prune_audit_down()`,
      );
      try {
        await expect(
          pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true }),
        ).rejects.toThrow(/prune audit store down/);
        // the three eligible sessions were deleted inside the transaction, then undone: all four rows are identical
        expect(await snapshot(c)).toEqual(sessionsBefore);
        // and no success record exists
        expect(await prunedAuditIds(c)).toEqual(auditBefore);
      } finally {
        await c.query('DROP TRIGGER IF EXISTS test_prune_audit_down ON operator_audit');
        await c.query('DROP FUNCTION IF EXISTS test_prune_audit_down()');
      }

      // control: with the audit store back, the very same call really does delete the three and record it once
      const done = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      expect(done).toMatchObject({ eligible: 3, deleted: 3 });
      expect(await snapshot(c)).toHaveLength(1);
      expect(await prunedAuditIds(c)).toHaveLength(auditBefore.length + 1);
    });
  });

  it('when the deletion fails, no success audit record is committed and the sessions are untouched', async () => {
    await withDb(async (c) => {
      await seed(c);
      const sessionsBefore = await snapshot(c);
      const auditBefore = await prunedAuditIds(c);

      await c.query(
        `CREATE OR REPLACE FUNCTION test_prune_delete_refused() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'session delete refused'; END $$`,
      );
      await c.query(
        `CREATE TRIGGER test_prune_delete_refused BEFORE DELETE ON operator_session
           FOR EACH ROW EXECUTE FUNCTION test_prune_delete_refused()`,
      );
      try {
        await expect(
          pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true }),
        ).rejects.toThrow(/session delete refused/);
        expect(await snapshot(c)).toEqual(sessionsBefore);
        expect(await prunedAuditIds(c)).toEqual(auditBefore);
      } finally {
        await c.query('DROP TRIGGER IF EXISTS test_prune_delete_refused ON operator_session');
        await c.query('DROP FUNCTION IF EXISTS test_prune_delete_refused()');
      }

      // control: once the obstacle is gone the same call succeeds and records exactly one success
      const done = await pruneOperatorSessions(ctxOf(c), { olderThanDays: 90, apply: true });
      expect(done).toMatchObject({ eligible: 3, deleted: 3 });
      expect(await prunedAuditIds(c)).toHaveLength(auditBefore.length + 1);
    });
  });
});
