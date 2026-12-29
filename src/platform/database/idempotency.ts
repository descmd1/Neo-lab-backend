import { ApiException } from '../http/errors.js';
import { fingerprint } from '../fingerprint.js';
import type { Tx } from './database.js';

/**
 * Claims an Idempotency-Key inside the caller's transaction. True: first use, apply the change.
 * False: the same request was already applied. The same key with another kind of change or other
 * content is refused (409), never reported as done (D-078).
 *
 * The content's hash is kept after the kind (`kind:hash`). Receipts written before D-078 hold the
 * kind only, so for those only the kind can be compared.
 */
export async function claimIdempotencyKey(
  trx: Tx,
  receipt: { businessId: string; userId: string; key: string; kind: string; content: unknown },
): Promise<boolean> {
  const stored = `${receipt.kind}:${fingerprint(receipt.content)}`;
  const inserted = await trx
    .insertInto('mutation_receipt')
    .values({
      business_id: receipt.businessId,
      idempotency_key: receipt.key,
      kind: stored,
      user_id: receipt.userId,
    })
    // a concurrent request with the same key waits here until the first one commits
    .onConflict((oc) => oc.columns(['business_id', 'idempotency_key']).doNothing())
    .returning('idempotency_key')
    .executeTakeFirst();
  if (inserted !== undefined) return true;
  const earlier = await trx
    .selectFrom('mutation_receipt')
    .select('kind')
    .where('idempotency_key', '=', receipt.key)
    .executeTakeFirst();
  if (earlier?.kind === stored || earlier?.kind === receipt.kind) return false;
  throw new ApiException(
    'idempotency_conflict',
    'This Idempotency-Key was already used for a different change. Nothing was applied.',
  );
}
