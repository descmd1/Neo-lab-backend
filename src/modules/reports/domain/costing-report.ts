import type { StockEvent } from '../../inventory/domain/contract.js';
import { localDate } from '../../inventory/domain/dates.js';
import { basisPoints, minorToNumber } from '../../inventory/domain/money.js';
import {
  allocationCost,
  round6,
  stockLevels,
  unvaluedBase,
  type ProjectionState,
} from '../../inventory/domain/projection.js';

/**
 * The money reports (D-005, approved 2026-12-12). Pure: given the replayed stock state they add up
 * exact integer costs. Nothing is multiplied or divided here except in whole basis points.
 *
 * Rules (approved):
 *  - gross margin is revenue minus cost of goods sold over the sales whose every draw has a known
 *    cost; any other sale is reported as "cost unknown" with its revenue and never inside margin;
 *  - margin is always returned together with its coverage (the share of sales value costed);
 *  - a sale recorded before the delivery that covers it is costed from that delivery and flagged;
 *  - stock value counts only batches with a recorded cost; the rest is a quantity, not a value;
 *  - waste and stock-count variance are valued for losses only, at known cost only.
 */

export interface PeriodSpec {
  from: string;
  to: string;
  timeZone: string;
}

const inPeriod = (iso: string, p: PeriodSpec): boolean => {
  const d = localDate(new Date(iso), p.timeZone);
  return d >= p.from && d <= p.to;
};

export interface MarginFigures {
  /** all non-voided sales in the period (matches the sales report) */
  salesMinor: number;
  salesCount: number;
  /** sales whose every draw has a known cost */
  costedSalesMinor: number;
  costedSalesCount: number;
  costOfGoodsSoldMinor: number;
  grossMarginMinor: number;
  /** margin as basis points of the costed revenue; null when there is no costed revenue */
  grossMarginBps: number | null;
  /** sales with at least one draw of unknown cost: revenue is real, margin is unknown */
  uncostedSalesMinor: number;
  uncostedSalesCount: number;
  /** share of the sales value that is costed, in basis points; null when there were no sales */
  coverageBps: number | null;
  complete: boolean;
  /** costed sales whose cost came from a delivery recorded after the sale (decision 2) */
  costedFromLaterDeliveryCount: number;
}

export function marginFigures(
  events: StockEvent[],
  state: ProjectionState,
  period: PeriodSpec,
): MarginFigures {
  let sales = 0n;
  let costedSales = 0n;
  let cogs = 0n;
  let uncosted = 0n;
  let salesCount = 0;
  let costedCount = 0;
  let uncostedCount = 0;
  let later = 0;
  for (const e of events) {
    if (e.type !== 'sale' || state.voidedSales.has(e.id) || !inPeriod(e.occurredAt, period))
      continue;
    const total = BigInt(e.payload.totalMinor);
    sales += total;
    salesCount += 1;
    const c = allocationCost(state.allocations.get(e.id));
    if (c.complete) {
      costedSales += total;
      cogs += c.costMinor;
      costedCount += 1;
      if (c.costedFromLaterDelivery) later += 1;
    } else {
      uncosted += total;
      uncostedCount += 1;
    }
  }
  const margin = costedSales - cogs;
  const bps = basisPoints(margin, costedSales);
  const coverage = basisPoints(costedSales, sales);
  return {
    salesMinor: minorToNumber(sales),
    salesCount,
    costedSalesMinor: minorToNumber(costedSales),
    costedSalesCount: costedCount,
    costOfGoodsSoldMinor: minorToNumber(cogs),
    grossMarginMinor: minorToNumber(margin),
    grossMarginBps: bps === null ? null : Number(bps),
    uncostedSalesMinor: minorToNumber(uncosted),
    uncostedSalesCount: uncostedCount,
    coverageBps: coverage === null ? null : Number(coverage),
    complete: uncostedCount === 0,
    costedFromLaterDeliveryCount: later,
  };
}

/** Losses in the period, keyed `source:reason:productId`, valued at known cost only. */
export interface LossFigure {
  source: 'spoilage' | 'adjustment' | 'count';
  reason: string;
  productId: string;
  eventCount: number;
  qtyBase: number;
  /** exact cost of the parts of these losses whose cost is known */
  valueMinor: number;
  /** quantity of these losses whose cost is not known (no value is shown for it) */
  unvaluedQtyBase: number;
}

export function lossFigures(
  events: StockEvent[],
  state: ProjectionState,
  period: PeriodSpec,
): LossFigure[] {
  const out = new Map<string, LossFigure & { value: bigint }>();
  for (const e of events) {
    if (!inPeriod(e.occurredAt, period)) continue;
    let source: LossFigure['source'];
    let reason: string;
    if (e.type === 'spoilage') {
      source = 'spoilage';
      reason = e.payload.reason;
    } else if (e.type === 'adjustment' && e.payload.qtyBaseDelta < 0) {
      source = 'adjustment';
      reason = e.payload.reason;
    } else if (e.type === 'count' && (state.movements.get(e.id)?.deltaBase ?? 0) < 0) {
      source = 'count';
      reason = 'count_variance';
    } else continue;
    const c = allocationCost(state.allocations.get(e.id));
    const key = `${source}:${reason}:${e.productId}`;
    const f = out.get(key) ?? {
      source,
      reason,
      productId: e.productId,
      eventCount: 0,
      qtyBase: 0,
      valueMinor: 0,
      unvaluedQtyBase: 0,
      value: 0n,
    };
    f.eventCount += 1;
    const lost = (state.allocations.get(e.id) ?? []).reduce((t, a) => t + a.qtyBase, 0);
    f.qtyBase = round6(f.qtyBase + lost);
    f.unvaluedQtyBase = round6(f.unvaluedQtyBase + c.unknownBase);
    f.value += c.costMinor;
    f.valueMinor = minorToNumber(f.value);
    out.set(key, f);
  }
  return [...out.values()].map((f) => ({
    source: f.source,
    reason: f.reason,
    productId: f.productId,
    eventCount: f.eventCount,
    qtyBase: f.qtyBase,
    valueMinor: f.valueMinor,
    unvaluedQtyBase: f.unvaluedQtyBase,
  }));
}

export interface StockValueLine {
  productId: string;
  /** exact cost still held in batches that have a recorded cost */
  valueMinor: number;
  /** quantity held with no recorded cost: shown as a quantity, never as a value */
  unvaluedQtyBase: number;
  /** stock sold beyond recorded stock and not yet covered: the quantity short */
  shortBase: number;
}

export function stockValueLines(
  state: ProjectionState,
  productIds: Iterable<string>,
): StockValueLine[] {
  const levels = new Map(stockLevels(state).map((l) => [l.productId, l]));
  const out: StockValueLine[] = [];
  for (const id of productIds) {
    const p = state.products.get(id);
    out.push({
      productId: id,
      valueMinor: levels.get(id)?.valueMinor ?? 0,
      unvaluedQtyBase: unvaluedBase(state, id),
      shortBase: p === undefined ? 0 : Math.max(-p.looseQtyBase, 0),
    });
  }
  return out;
}
