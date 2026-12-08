import type { ClientBase } from 'pg';
import { generateOperatorKey, type OperatorKey } from '../../src/operator/keys.js';

/** A test operator: a handle and the key that proves who they are. */
export interface TestOperator {
  handle: string;
  key: OperatorKey;
}

export function newOperator(handle: string): TestOperator {
  return { handle, key: generateOperatorKey() };
}

/**
 * Registers an operator by direct insert (the harness is the root of trust in tests). Idempotent.
 * Production registers operators with `account bootstrap` or two-operator approval; those paths
 * are exercised by operator.test.ts.
 */
export async function insertOperator(
  client: ClientBase,
  operator: TestOperator,
  now: Date = new Date(),
): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO operator_account (handle, display_name, public_key, fingerprint, created_at, added_via)
     VALUES ($1, $2, $3, $4, $5, 'bootstrap')
     ON CONFLICT (handle) DO UPDATE SET handle = EXCLUDED.handle RETURNING id`,
    [
      operator.handle,
      `Test ${operator.handle}`,
      operator.key.publicKey,
      operator.key.fingerprint,
      now,
    ],
  );
  return res.rows[0]?.id ?? '';
}
