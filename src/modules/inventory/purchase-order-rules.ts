import type { Tx } from '../../platform/database/database.js';
import { ApiException, type ErrorDetail } from '../../platform/http/errors.js';
import type { PurchaseOrder } from './domain/contract.js';
import type { PurchaseOrderInput } from './schemas.js';

type Status = PurchaseOrder['status'];

/** draft → sent → received, and a draft or sent order can be cancelled. Never backwards (D-082). */
export const PO_TRANSITIONS: Record<Status, readonly Status[]> = {
  draft: ['draft', 'sent', 'cancelled'],
  sent: ['sent', 'received', 'cancelled'],
  received: ['received'],
  cancelled: ['cancelled'],
};
/** an order can be first saved as these */
export const PO_INITIAL: readonly Status[] = ['draft', 'sent'];

export interface StoredPurchaseOrder {
  supplierId: string;
  status: Status;
  lines: PurchaseOrderInput['lines'];
  expectedAt: string | null;
  receivedAt: string | null;
}

const invalid = (field: string, rule: string, message: string): ErrorDetail => ({
  field,
  rule,
  message,
});

/** The same order content, whatever the order of keys or the letter case of ids. */
const content = (o: {
  supplierId: string;
  lines: PurchaseOrderInput['lines'];
  expectedAt?: string | null | undefined;
}): string =>
  JSON.stringify([
    o.supplierId.toLowerCase(),
    o.expectedAt ?? null,
    o.lines.map((l) => [
      l.productId.toLowerCase(),
      l.unitId.toLowerCase(),
      l.qty,
      l.expectedCostPerUnitMinor ?? null,
      l.receivedQty ?? null,
    ]),
  ]);

/** May an order that is `stored` (or new) be saved as `next`? Throws 409 if not. */
export function assertTransition(
  stored: StoredPurchaseOrder | undefined,
  next: PurchaseOrderInput,
): void {
  const refuse = (field: string, rule: string, message: string): never => {
    throw new ApiException('conflict', message, [invalid(field, rule, message)]);
  };
  if (stored === undefined) {
    if (!PO_INITIAL.includes(next.status))
      refuse(
        'status',
        'invalid_status_transition',
        `A new purchase order cannot start as ${next.status}.`,
      );
    return;
  }
  if (!PO_TRANSITIONS[stored.status].includes(next.status))
    refuse(
      'status',
      'invalid_status_transition',
      `A ${stored.status} purchase order cannot become ${next.status}.`,
    );
  const closed = stored.status === 'received' || stored.status === 'cancelled';
  // an exact repeat of a finished order is harmless; anything else would rewrite history
  if (closed && content(stored) !== content(next))
    refuse('status', 'order_closed', `A ${stored.status} purchase order cannot be changed.`);
  if (stored.status === 'sent' && stored.supplierId !== next.supplierId.toLowerCase())
    refuse('supplierId', 'supplier_fixed', 'The supplier of a sent order cannot be changed.');
}

/** Rules that need no database. */
export function shapeProblems(po: PurchaseOrderInput): ErrorDetail[] {
  const problems: ErrorDetail[] = [];
  if ((po.status === 'sent' || po.status === 'received') && po.lines.length === 0)
    problems.push(invalid('lines', 'required', `A ${po.status} order needs at least one line.`));
  if (po.receivedAt != null && po.status !== 'received')
    problems.push(invalid('receivedAt', 'not_received', 'Only a received order has this.'));
  const seen = new Set<string>();
  po.lines.forEach((l, i) => {
    const key = `${l.productId}:${l.unitId}`.toLowerCase();
    if (seen.has(key))
      problems.push(
        invalid(`lines.${i}`, 'duplicate_line', 'The same product and unit is listed twice.'),
      );
    seen.add(key);
  });
  return problems;
}

/**
 * Every line names a product of this business (row-level security) and one of that product's
 * units. An archived product stays valid: its open orders must still be received or cancelled.
 */
export async function referenceProblems(trx: Tx, po: PurchaseOrderInput): Promise<ErrorDetail[]> {
  if (po.lines.length === 0) return [];
  const rows = await trx
    .selectFrom('unit')
    .select(['id', 'product_id'])
    .where(
      'product_id',
      'in',
      po.lines.map((l) => l.productId),
    )
    .execute();
  const productOfUnit = new Map(rows.map((r) => [r.id, r.product_id]));
  const products = new Set(rows.map((r) => r.product_id));
  return po.lines.flatMap((l, i) => {
    if (!products.has(l.productId.toLowerCase()))
      return [invalid(`lines.${i}.productId`, 'unknown_product', 'The product does not exist.')];
    if (productOfUnit.get(l.unitId.toLowerCase()) !== l.productId.toLowerCase())
      return [
        invalid(`lines.${i}.unitId`, 'unknown_unit', 'The unit does not belong to the product.'),
      ];
    return [];
  });
}
