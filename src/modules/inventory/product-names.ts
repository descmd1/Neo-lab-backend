import { sql } from 'kysely';
import type { Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';

/**
 * Product names are unique among a business's live products, whatever the letter case. There is no
 * unique index (older data may already hold twins), so every write that can give a product a name
 * takes this per-business lock first and then checks, in the same transaction (D-078).
 */
export async function lockProductNames(trx: Tx, businessId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`products.name:${businessId}`}, 0))`.execute(
    trx,
  );
}

/** The live product of this business that has the name, if any (row-level security scopes it). */
export async function productNameHolder(
  trx: Tx,
  name: string,
  exceptProductId?: string,
): Promise<string | undefined> {
  let q = trx
    .selectFrom('product')
    .select('id')
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .where('archived_at', 'is', null)
    .orderBy('id')
    .limit(1);
  if (exceptProductId !== undefined) q = q.where('id', '!=', exceptProductId);
  return (await q.executeTakeFirst())?.id;
}

const DUPLICATE_NAME = 'A product with this name already exists.';

/** 409 `conflict` that a client can act on without reading the message (D-079). */
export const duplicateNameError = (existingProductId: string): ApiException =>
  new ApiException('conflict', DUPLICATE_NAME, [
    { field: 'name', rule: 'duplicate_name', message: DUPLICATE_NAME, existingProductId },
  ]);

export const duplicateNameMessage = (name: string): string =>
  `A product called "${name}" already exists.`;
