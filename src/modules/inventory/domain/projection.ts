import type { Batch, StockEvent, StockLevel, Unit } from './contract.js';
import { localDate } from './dates.js';
import {
  deliveryTotalMinor,
  drawCost,
  minorToNumber,
  newBatchCost,
  remainingCost,
  toMicro,
  undrawCost,
  type BatchCost,
} from './money.js';

/**
 * Event projection with FEFO (first-expiry-first-out): a 1:1 port of the PWA's
 * `src/lib/domain/projection.ts`. The device runs the same rules on its unsynced events, so the
 * server and the phone never disagree about which batch a sale came from.
 *
 * Events are replayed in business-time order (occurredAt, id), so an event recorded offline
 * yesterday and synced today slots into its true place in history (D-057). The server's `seq` is
 * not used here; it stays authoritative for ingestion and sync cursors. A void is ordered after the
 * sale it reverses (see `sortEvents`).
 */

export function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function baseUnit(units: readonly Unit[]): Unit | undefined {
  return units.find((u) => u.isBase);
}

export function fromBase(qtyBase: number, unit: Pick<Unit, 'factor'>): number {
  return round6(qtyBase / unit.factor);
}

/** Part of an unbatched removal that a later delivery covered, with the exact cost it took (D-005). */
export interface Cover {
  batchId: string;
  qtyBase: number;
  micro: bigint;
  costMinor: bigint | null;
}

export interface Allocation {
  batchId: string | null;
  qtyBase: number;
  /**
   * INFORMATIONAL ONLY (D-005, approved 2026-12-12): a float cost per base unit kept so existing
   * API responses do not change. No total, value or margin is ever computed from it.
   */
  costPerBaseMinor?: number;
  /**
   * The exact cost of this draw in minor units, from cumulative rounding of its batch (money.ts);
   * null when it is not known: the batch has no recorded cost, the stock was found rather than
   * delivered, or the sale ran past recorded stock and no later delivery covered it.
   */
  costMinor: bigint | null;
  /** unbatched removals only: later deliveries that covered it, oldest first (D-005 decision 2) */
  covers?: Cover[];
  /** unbatched removal, whole quantity still waiting for a delivery to cover it */
  pending?: true;
  /** costed from a later delivery: the sale was recorded before the delivery that covers it */
  costedFromLaterDelivery?: true;
  /** never costable: part of it was covered by stock with no cost, or by a count or adjustment */
  costUnknown?: true;
  /** a sale took this from an expired batch because a Manager or Owner approved the batch (D-063) */
  viaExpiredApproval?: true;
}

/**
 * Inputs of a replay besides the events (D-063). Both come from the server, never from a device:
 * the business time zone (a batch is usable through the whole local day of its expiry date) and the
 * ids of the batches that an authenticated Owner or Manager approved for sale after expiry.
 */
export interface ProjectionOptions {
  timeZone?: string;
  approvedExpiredBatchIds?: ReadonlySet<string>;
}

export interface ProductState {
  batches: Batch[];
  looseQtyBase: number;
  /** unbatched removals that ran past recorded stock and are not covered yet, oldest first */
  oversold: Allocation[];
  /** index of the first entry of `oversold` that can still be pending (a queue without O(n) shifts) */
  oversoldHead: number;
  lastCostPerBaseMinor?: number;
}

export interface StockIssue {
  kind: 'negative_stock' | 'expired_stock';
  productId: string;
  eventId: string;
  shortByBase: number;
  /** expired_stock: the unapproved expired batches the sale could not use */
  batchIds?: string[];
  /** expired_stock: the sale was judged at the server's receipt time because it was backdated (D-064) */
  backdated?: true;
}

/** What one event did to stock, in base units, at its replay position (D-057). */
export interface Movement {
  /** signed change of on-hand stock; for a count it is the variance */
  deltaBase: number;
  /** counts only: on hand just before the count, as replayed by the server */
  expectedBase?: number;
  countedBase?: number;
}

export interface ProjectionState {
  products: Map<string, ProductState>;
  allocations: Map<string, Allocation[]>;
  voidedSales: Set<string>;
  /** exact cost state of every delivery batch by batch id (D-005); kept after a batch empties */
  costs: Map<string, BatchCost>;
  issues: StockIssue[];
  /** per event id, filled during replay; read-only audit information, never an input */
  movements: Map<string, Movement>;
  options: ProjectionOptions;
}

export function emptyState(options: ProjectionOptions = {}): ProjectionState {
  return {
    products: new Map(),
    allocations: new Map(),
    voidedSales: new Set(),
    costs: new Map(),
    issues: [],
    movements: new Map(),
    options,
  };
}

/**
 * D-064: an event whose device time is more than this long before the server stored it is
 * "suspiciously backdated". The same 24 h as the future-clock tolerance.
 */
export const BACKDATE_TOLERANCE_MS = 24 * 3_600_000;

/**
 * The instant at which a sale is judged for expiry (D-063, D-064). Normally the device's own
 * `occurredAt`, so a genuine offline sale is judged when it happened. When the device time is more
 * than 24 h before the server received the event, the device time cannot be trusted to place the
 * sale before the expiry date, so the server's receipt time is used instead.
 */
export function expiryJudgedAt(e: { occurredAt: string; receivedAt?: string }): string {
  if (e.receivedAt === undefined) return e.occurredAt;
  return Date.parse(e.receivedAt) - Date.parse(e.occurredAt) > BACKDATE_TOLERANCE_MS
    ? e.receivedAt
    : e.occurredAt;
}

/** True when the batch has an expiry date and `at` falls on a later local day (D-063). */
export function isExpiredAt(b: Pick<Batch, 'expiryDate'>, at: string, timeZone = 'UTC'): boolean {
  return b.expiryDate !== undefined && localDate(new Date(at), timeZone) > b.expiryDate;
}

function getProduct(s: ProjectionState, productId: string): ProductState {
  let p = s.products.get(productId);
  if (p === undefined) {
    p = { batches: [], looseQtyBase: 0, oversold: [], oversoldHead: 0 };
    s.products.set(productId, p);
  }
  return p;
}

/** FEFO order: earliest expiry first; batches without expiry last; ties by received time. */
export function fefoOrder(batches: Batch[]): Batch[] {
  return [...batches].sort((a, b) => {
    if (a.expiryDate !== undefined && b.expiryDate !== undefined && a.expiryDate !== b.expiryDate)
      return a.expiryDate < b.expiryDate ? -1 : 1;
    if (a.expiryDate !== undefined && b.expiryDate === undefined) return -1;
    if (a.expiryDate === undefined && b.expiryDate !== undefined) return 1;
    return a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0;
  });
}

function deduct(
  s: ProjectionState,
  p: ProductState,
  productId: string,
  eventId: string,
  qtyBase: number,
  flagShortage: boolean,
  preferBatchId?: string,
  /** sales only: skip expired batches unless approved, and flag what could not be covered */
  saleAt?: string,
  backdated = false,
): Allocation[] {
  const allocs: Allocation[] = [];
  let need = round6(qtyBase);
  // a loss that names a batch takes from it first; whatever it cannot cover follows FEFO (D-062)
  const ordered = fefoOrder(p.batches);
  const named = preferBatchId === undefined ? -1 : ordered.findIndex((b) => b.id === preferBatchId);
  if (named > 0) ordered.unshift(...ordered.splice(named, 1));
  const skipped: Batch[] = [];
  for (const b of ordered) {
    if (need <= 0) break;
    if (b.qtyRemainingBase <= 0) continue;
    let viaApproval = false;
    if (saleAt !== undefined && isExpiredAt(b, saleAt, s.options.timeZone)) {
      // an expired batch is sold from only after an Owner or Manager approved it (D-063)
      if (s.options.approvedExpiredBatchIds?.has(b.id) !== true) {
        skipped.push(b);
        continue;
      }
      viaApproval = true;
    }
    const take = Math.min(b.qtyRemainingBase, need);
    b.qtyRemainingBase = round6(b.qtyRemainingBase - take);
    need = round6(need - take);
    const batchCost = s.costs.get(b.id);
    allocs.push({
      batchId: b.id,
      qtyBase: take,
      costPerBaseMinor: b.costPerBaseMinor,
      costMinor: batchCost === undefined ? null : drawCost(batchCost, toMicro(take)),
      ...(viaApproval ? { viaExpiredApproval: true as const } : {}),
    });
  }
  if (need > 0) {
    const before = p.looseQtyBase;
    p.looseQtyBase = round6(p.looseQtyBase - need);
    const loose: Allocation = {
      batchId: null,
      qtyBase: need,
      costPerBaseMinor: p.lastCostPerBaseMinor,
      costMinor: null,
    };
    allocs.push(loose);
    if (before <= 0) {
      // all of it ran past recorded stock: a later delivery may cover (and so cost) it (D-005)
      loose.pending = true;
      loose.covers = [];
      p.oversold.push(loose);
    } else {
      loose.costUnknown = true; // part came from found stock, which has no recorded cost
    }
    const shortBy = round6(Math.min(need, need - Math.max(before, 0)));
    if (flagShortage && p.looseQtyBase < 0 && shortBy > 0) {
      // the part that unapproved expired stock could physically have covered is reported as
      // expired_stock; only the rest is a real shortfall (D-006, D-063)
      const expiredQty = round6(skipped.reduce((t, b) => t + b.qtyRemainingBase, 0));
      const expiredPart = round6(Math.min(shortBy, expiredQty));
      if (expiredPart > 0) {
        s.issues.push({
          kind: 'expired_stock',
          productId,
          eventId,
          shortByBase: expiredPart,
          batchIds: skipped.map((b) => b.id),
          ...(backdated ? { backdated: true as const } : {}),
        });
      }
      const rest = round6(shortBy - expiredPart);
      if (rest > 0)
        s.issues.push({ kind: 'negative_stock', productId, eventId, shortByBase: rest });
    }
  }
  p.batches = p.batches.filter((b) => b.qtyRemainingBase > 0);
  return allocs;
}

/** The oldest unbatched removal still waiting for cover, or undefined. Entries are dropped lazily. */
function oldestPending(p: ProductState): Allocation | undefined {
  while (p.oversoldHead < p.oversold.length && p.oversold[p.oversoldHead]?.pending !== true)
    p.oversoldHead++;
  if (p.oversoldHead > 1024 && p.oversoldHead * 2 > p.oversold.length) {
    p.oversold = p.oversold.slice(p.oversoldHead);
    p.oversoldHead = 0;
  }
  return p.oversold[p.oversoldHead];
}

/** The covered quantity of an unbatched removal, in base units. */
function coveredBase(a: Allocation): number {
  return round6((a.covers ?? []).reduce((t, c) => t + c.qtyBase, 0));
}

/**
 * A delivery covers sales that ran past recorded stock, oldest first, and so gives them a cost
 * (D-005, decision 2). The cost of each part is the exact cumulative draw of the covering batch.
 */
function coverOversold(p: ProductState, batchId: string, cost: BatchCost, coverBase: number): void {
  let left = toMicro(coverBase);
  while (left > 0n) {
    const a = oldestPending(p);
    if (a === undefined) {
      drawCost(cost, left); // defensive: the deficit and the queue are kept equal, so this is unreachable
      return;
    }
    const need = toMicro(round6(a.qtyBase - coveredBase(a)));
    const part = need < left ? need : left;
    const partBase = round6(Number(part) / 1e6);
    (a.covers ??= []).push({
      batchId,
      qtyBase: partBase,
      micro: part,
      costMinor: drawCost(cost, part),
    });
    left -= part;
    if (part === need) {
      delete a.pending;
      const covers = a.covers;
      if (a.costUnknown !== true && covers.every((c) => c.costMinor !== null)) {
        a.costMinor = covers.reduce((t, c) => t + (c.costMinor ?? 0n), 0n);
        a.costedFromLaterDelivery = true;
      } else a.costUnknown = true;
    }
  }
}

/**
 * Stock added without a delivery (a positive adjustment, a count above expected) cancels
 * oversold quantity too, but it has no cost, so what it cancels can never be costed.
 */
function settleOversoldUncosted(p: ProductState, addedBase: number): void {
  let left = toMicro(addedBase);
  while (left > 0n) {
    const a = oldestPending(p);
    if (a === undefined) return;
    const need = toMicro(round6(a.qtyBase - coveredBase(a)));
    a.costUnknown = true;
    if (need <= left) {
      left -= need;
      delete a.pending;
      // the rest of it was cancelled by uncosted stock: record that as an uncosted cover
      a.covers ??= [];
      a.covers.push({
        batchId: '',
        qtyBase: round6(Number(need) / 1e6),
        micro: need,
        costMinor: null,
      });
    } else {
      a.covers ??= [];
      a.covers.push({
        batchId: '',
        qtyBase: round6(Number(left) / 1e6),
        micro: left,
        costMinor: null,
      });
      left = 0n;
    }
  }
}

export function onHand(p: ProductState | undefined): number {
  if (p === undefined) return 0;
  return round6(p.batches.reduce((t, b) => t + b.qtyRemainingBase, 0) + p.looseQtyBase);
}

export function applyEvent(s: ProjectionState, e: StockEvent): void {
  const p = getProduct(s, e.productId);
  switch (e.type) {
    case 'stock_in': {
      const { qtyBase, totalCostMinor, costPerUnitMinor, qty } = e.payload;
      const total =
        totalCostMinor ?? (costPerUnitMinor !== undefined ? costPerUnitMinor * qty : undefined);
      const costPerBase = total !== undefined && qtyBase > 0 ? total / qtyBase : undefined;
      // exact cost state of the delivery (D-005): the total paid, or unknown, never estimated
      const cost = newBatchCost(
        deliveryTotalMinor({ qty, totalCostMinor, costPerUnitMinor }),
        toMicro(qtyBase),
      );
      s.costs.set(e.payload.batchId, cost);
      const batch: Batch = {
        id: e.payload.batchId,
        productId: e.productId,
        receivedAt: e.occurredAt,
        expiryDate: e.payload.expiryDate,
        qtyReceivedBase: qtyBase,
        qtyRemainingBase: qtyBase,
        costPerBaseMinor: costPerBase,
        supplierId: e.payload.supplierId,
      };
      // stock sold before the delivery was recorded came from this delivery
      if (p.looseQtyBase < 0) {
        const cover = Math.min(-p.looseQtyBase, batch.qtyRemainingBase);
        batch.qtyRemainingBase = round6(batch.qtyRemainingBase - cover);
        p.looseQtyBase = round6(p.looseQtyBase + cover);
        coverOversold(p, batch.id, cost, cover);
      }
      if (costPerBase !== undefined) p.lastCostPerBaseMinor = costPerBase;
      if (batch.qtyRemainingBase > 0) p.batches.push(batch);
      s.movements.set(e.id, { deltaBase: qtyBase });
      break;
    }
    case 'sale':
      s.allocations.set(
        e.id,
        deduct(
          s,
          p,
          e.productId,
          e.id,
          e.payload.qtyBase,
          true,
          undefined,
          expiryJudgedAt(e),
          expiryJudgedAt(e) !== e.occurredAt,
        ),
      );
      s.movements.set(e.id, { deltaBase: -e.payload.qtyBase });
      break;
    case 'spoilage':
      s.allocations.set(
        e.id,
        deduct(s, p, e.productId, e.id, e.payload.qtyBase, false, e.payload.batchId),
      );
      s.movements.set(e.id, { deltaBase: -e.payload.qtyBase });
      break;
    case 'adjustment': {
      const d = e.payload.qtyBaseDelta;
      if (d < 0) s.allocations.set(e.id, deduct(s, p, e.productId, e.id, -d, false));
      else {
        p.looseQtyBase = round6(p.looseQtyBase + d);
        settleOversoldUncosted(p, d);
      }
      s.movements.set(e.id, { deltaBase: d });
      break;
    }
    case 'count': {
      const expected = onHand(p);
      const delta = round6(e.payload.countedBase - expected);
      s.movements.set(e.id, {
        deltaBase: delta,
        expectedBase: expected,
        countedBase: e.payload.countedBase,
      });
      if (delta < 0) s.allocations.set(e.id, deduct(s, p, e.productId, e.id, -delta, false));
      else if (delta > 0) {
        p.looseQtyBase = round6(p.looseQtyBase + delta);
        settleOversoldUncosted(p, delta);
      }
      // a count settles any oversell on this product
      s.issues = s.issues.filter((i) => i.productId !== e.productId);
      break;
    }
    case 'sale_void': {
      const target = e.payload.saleEventId;
      if (s.voidedSales.has(target)) break;
      const allocs = s.allocations.get(target);
      if (allocs === undefined) break;
      s.voidedSales.add(target);
      for (const a of allocs) {
        const restore = (batchId: string, qtyBase: number, costMinor: bigint | null): void => {
          const bc = s.costs.get(batchId);
          if (bc !== undefined) undrawCost(bc, toMicro(qtyBase), costMinor);
          const b = p.batches.find((x) => x.id === batchId);
          if (b !== undefined) b.qtyRemainingBase = round6(b.qtyRemainingBase + qtyBase);
          else {
            // batch was fully used; bring it back with what we return
            p.batches.push({
              id: batchId,
              productId: e.productId,
              receivedAt: e.occurredAt,
              qtyReceivedBase: qtyBase,
              qtyRemainingBase: qtyBase,
              costPerBaseMinor: a.costPerBaseMinor,
            });
          }
        };
        if (a.batchId !== null) restore(a.batchId, a.qtyBase, a.costMinor);
        else {
          // parts a later delivery covered go back to that batch, with their exact cost; the
          // rest (still uncovered, or cancelled by uncosted stock) goes back to loose stock
          const batchCovers = (a.covers ?? []).filter((c) => c.batchId !== '');
          for (const c of batchCovers) restore(c.batchId, c.qtyBase, c.costMinor);
          const back = round6(a.qtyBase - batchCovers.reduce((t, c) => t + c.qtyBase, 0));
          p.looseQtyBase = round6(p.looseQtyBase + back);
          delete a.pending;
        }
      }
      s.issues = s.issues.filter((i) => i.eventId !== target);
      s.movements.set(e.id, { deltaBase: round6(allocs.reduce((t, x) => t + x.qtyBase, 0)) });
      break;
    }
  }
}

interface Orderable {
  id: string;
  occurredAt: string;
  type: string;
  payload: unknown;
}

/**
 * Replay order (D-002 as amended by D-057): the sort key is (time, rank, id).
 *  - every event except a void has time = occurredAt and rank 0;
 *  - a `sale_void` has time = the later of its own occurredAt and the occurredAt of the sale it
 *    reverses, and rank 1. A void is therefore never replayed before its sale, even when the
 *    device clock that recorded it is behind or the sale is dated in the future, and when the two
 *    times are equal the void still follows the sale whatever their ids are.
 * `id` is the final tie-break. It does not depend on arrival, so the order, and the projection, is
 * the same however the events arrived. The key is total (ids are unique) and uses only the events
 * themselves. The PWA must apply the same rule.
 */
export function sortEvents<T extends Orderable>(events: T[]): T[] {
  const saleTime = new Map<string, string>();
  for (const e of events) if (e.type === 'sale') saleTime.set(e.id, e.occurredAt);
  const keyed = events.map((e) => {
    if (e.type !== 'sale_void') return { e, at: e.occurredAt, rank: 0 };
    const target = (e.payload as { saleEventId?: unknown }).saleEventId;
    const saleAt = typeof target === 'string' ? saleTime.get(target) : undefined;
    return {
      e,
      at: saleAt !== undefined && saleAt > e.occurredAt ? saleAt : e.occurredAt,
      rank: 1,
    };
  });
  keyed.sort((a, b) =>
    a.at !== b.at
      ? a.at < b.at
        ? -1
        : 1
      : a.rank !== b.rank
        ? a.rank - b.rank
        : a.e.id < b.e.id
          ? -1
          : a.e.id > b.e.id
            ? 1
            : 0,
  );
  return keyed.map((k) => k.e);
}

export function project(events: StockEvent[], options: ProjectionOptions = {}): ProjectionState {
  const state = emptyState(options);
  for (const e of sortEvents(events)) applyEvent(state, e);
  return state;
}

export function stockLevels(s: ProjectionState): StockLevel[] {
  const out: StockLevel[] = [];
  for (const [productId, p] of s.products) {
    const expiries = p.batches
      .filter((b) => b.qtyRemainingBase > 0 && b.expiryDate !== undefined)
      .map((b) => b.expiryDate ?? '')
      .sort();
    // exact value: what is left of the recorded cost of each batch that has one. Batches with no
    // cost and loose stock are not valued (they are not worth 0, they are unknown): see unvalued().
    let value = 0n;
    for (const b of p.batches) {
      const c = s.costs.get(b.id);
      value += (c === undefined ? null : remainingCost(c)) ?? 0n;
    }
    out.push({
      productId,
      qtyOnHandBase: onHand(p),
      looseQtyBase: p.looseQtyBase,
      nearestExpiry: expiries[0],
      valueMinor: minorToNumber(value),
      lastCostPerBaseMinor: p.lastCostPerBaseMinor,
    });
  }
  return out;
}

export function allBatches(s: ProjectionState): Batch[] {
  return [...s.products.values()].flatMap((p) => p.batches);
}

/**
 * The exact cost of a removal: the sum of its draws, and whether every part of it has a cost.
 * `unknownBase` is the quantity whose cost is not known.
 */
export function allocationCost(allocs: Allocation[] | undefined): {
  costMinor: bigint;
  complete: boolean;
  unknownBase: number;
  costedFromLaterDelivery: boolean;
} {
  let costMinor = 0n;
  let unknownBase = 0;
  let later = false;
  for (const a of allocs ?? []) {
    if (a.costMinor === null) unknownBase = round6(unknownBase + a.qtyBase);
    else costMinor += a.costMinor;
    if (a.costedFromLaterDelivery === true) later = true;
  }
  return { costMinor, complete: unknownBase === 0, unknownBase, costedFromLaterDelivery: later };
}

/**
 * Stock on hand that has no cost and so is not valued: units in batches delivered without a cost,
 * and loose stock above zero (found or counted, never delivered). Quantities, never a value.
 */
export function unvaluedBase(s: ProjectionState, productId: string): number {
  const p = s.products.get(productId);
  if (p === undefined) return 0;
  let q = Math.max(p.looseQtyBase, 0);
  for (const b of p.batches) if (s.costs.get(b.id)?.totalMinor == null) q += b.qtyRemainingBase;
  return round6(q);
}
