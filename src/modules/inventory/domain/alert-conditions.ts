import { daysBetween } from './dates.js';
import { allBatches, baseUnit, stockLevels, type ProjectionState } from './projection.js';
import type { ProductWithUnits } from './contract.js';

/**
 * The alert rules (Prompt 7, D-065). Pure: given the replayed stock state and today's date in the
 * business timezone, which low-stock and near-expiry conditions hold. Nothing here writes a stock
 * event, changes an expiry date or allocates stock.
 *
 *  - low_stock: a live (not archived) product with a reorder level above zero whose quantity on
 *    hand is STRICTLY BELOW that level (approved requirement, D-066: 11 kg or exactly 10 kg
 *    against a 10 kg level gives no alert; 9 kg does). This replaces the "at or below" of the first
 *    Prompt 7 build.
 *  - near_expiry: a batch that still has stock, has an expiry date, and expires in at most
 *    NEAR_EXPIRY_DAYS local calendar days. The expiry date is a date, not an instant: it is
 *    compared with today's date in the business timezone, so day 0 is "expires today", day 3 is
 *    included, day 4 is not. A batch whose expiry date has passed is still reported (as expired)
 *    for as long as it holds stock.
 */
export const NEAR_EXPIRY_DAYS = 3;

export interface AlertCondition {
  /** stable identity of the condition: 'low_stock:<product id>' or 'near_expiry:<batch id>' */
  key: string;
  kind: 'low_stock' | 'near_expiry';
  productId: string;
  batchId?: string;
  message: string;
}

export function lowStockKey(productId: string): string {
  return `low_stock:${productId}`;
}
export function nearExpiryKey(batchId: string): string {
  return `near_expiry:${batchId}`;
}

/** Whole days from `today` to `expiryDate` (negative once it has passed). Both are 'YYYY-MM-DD'. */
export function daysToExpiry(today: string, expiryDate: string): number {
  return daysBetween(today, expiryDate);
}

export function isNearExpiry(today: string, expiryDate: string): boolean {
  return daysToExpiry(today, expiryDate) <= NEAR_EXPIRY_DAYS;
}

export function isLowStock(onHandBase: number, reorderLevelBase: number): boolean {
  return reorderLevelBase > 0 && onHandBase < reorderLevelBase;
}

export function computeAlertConditions(args: {
  products: readonly ProductWithUnits[];
  state: ProjectionState;
  today: string;
}): AlertCondition[] {
  const { products, state, today } = args;
  const out: AlertCondition[] = [];
  const levels = new Map(stockLevels(state).map((l) => [l.productId, l]));
  const live = products.filter((p) => p.deletedAt === undefined);
  for (const p of live) {
    const onHand = levels.get(p.id)?.qtyOnHandBase ?? 0;
    if (isLowStock(onHand, p.reorderLevelBase)) {
      out.push({
        key: lowStockKey(p.id),
        kind: 'low_stock',
        productId: p.id,
        message: `${p.name} is low: ${onHand} ${baseUnit(p.units)?.name ?? ''} left`.trim(),
      });
    }
  }
  const byId = new Map(live.map((p) => [p.id, p]));
  for (const b of allBatches(state)) {
    const p = byId.get(b.productId);
    if (b.expiryDate === undefined || b.qtyRemainingBase <= 0 || p === undefined) continue;
    const d = daysToExpiry(today, b.expiryDate);
    if (d > NEAR_EXPIRY_DAYS) continue;
    const when = d < 0 ? 'expired' : d === 0 ? 'expires today' : `expire in ${d} d`;
    out.push({
      key: nearExpiryKey(b.id),
      kind: 'near_expiry',
      productId: b.productId,
      batchId: b.id,
      message: `${p.name}: ${b.qtyRemainingBase} ${baseUnit(p.units)?.name ?? ''} ${when}`,
    });
  }
  return out;
}
