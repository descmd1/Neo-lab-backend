import type { Batch, StockEvent, StockLevel, Unit } from './contract.js';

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

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function baseUnit(units: readonly Unit[]): Unit | undefined {
  return units.find((u) => u.isBase);
}

export function fromBase(qtyBase: number, unit: Pick<Unit, 'factor'>): number {
  return round4(qtyBase / unit.factor);
}

export interface Allocation {
  batchId: string | null;
  qtyBase: number;
  costPerBaseMinor?: number;
}

export interface ProductState {
  batches: Batch[];
  looseQtyBase: number;
  lastCostPerBaseMinor?: number;
}

export interface StockIssue {
  kind: 'negative_stock';
  productId: string;
  eventId: string;
  shortByBase: number;
}

export interface ProjectionState {
  products: Map<string, ProductState>;
  allocations: Map<string, Allocation[]>;
  voidedSales: Set<string>;
  issues: StockIssue[];
}

export function emptyState(): ProjectionState {
  return { products: new Map(), allocations: new Map(), voidedSales: new Set(), issues: [] };
}

function getProduct(s: ProjectionState, productId: string): ProductState {
  let p = s.products.get(productId);
  if (p === undefined) {
    p = { batches: [], looseQtyBase: 0 };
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
): Allocation[] {
  const allocs: Allocation[] = [];
  let need = round4(qtyBase);
  for (const b of fefoOrder(p.batches)) {
    if (need <= 0) break;
    if (b.qtyRemainingBase <= 0) continue;
    const take = Math.min(b.qtyRemainingBase, need);
    b.qtyRemainingBase = round4(b.qtyRemainingBase - take);
    need = round4(need - take);
    allocs.push({ batchId: b.id, qtyBase: take, costPerBaseMinor: b.costPerBaseMinor });
  }
  if (need > 0) {
    const before = p.looseQtyBase;
    p.looseQtyBase = round4(p.looseQtyBase - need);
    allocs.push({ batchId: null, qtyBase: need, costPerBaseMinor: p.lastCostPerBaseMinor });
    const shortBy = round4(Math.min(need, need - Math.max(before, 0)));
    if (flagShortage && p.looseQtyBase < 0 && shortBy > 0) {
      s.issues.push({ kind: 'negative_stock', productId, eventId, shortByBase: shortBy });
    }
  }
  p.batches = p.batches.filter((b) => b.qtyRemainingBase > 0);
  return allocs;
}

export function onHand(p: ProductState | undefined): number {
  if (p === undefined) return 0;
  return round4(p.batches.reduce((t, b) => t + b.qtyRemainingBase, 0) + p.looseQtyBase);
}

export function applyEvent(s: ProjectionState, e: StockEvent): void {
  const p = getProduct(s, e.productId);
  switch (e.type) {
    case 'stock_in': {
      const { qtyBase, totalCostMinor, costPerUnitMinor, qty } = e.payload;
      const total =
        totalCostMinor ?? (costPerUnitMinor !== undefined ? costPerUnitMinor * qty : undefined);
      const costPerBase = total !== undefined && qtyBase > 0 ? total / qtyBase : undefined;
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
        batch.qtyRemainingBase = round4(batch.qtyRemainingBase - cover);
        p.looseQtyBase = round4(p.looseQtyBase + cover);
      }
      if (costPerBase !== undefined) p.lastCostPerBaseMinor = costPerBase;
      if (batch.qtyRemainingBase > 0) p.batches.push(batch);
      break;
    }
    case 'sale':
      s.allocations.set(e.id, deduct(s, p, e.productId, e.id, e.payload.qtyBase, true));
      break;
    case 'spoilage':
      s.allocations.set(e.id, deduct(s, p, e.productId, e.id, e.payload.qtyBase, false));
      break;
    case 'adjustment': {
      const d = e.payload.qtyBaseDelta;
      if (d < 0) s.allocations.set(e.id, deduct(s, p, e.productId, e.id, -d, false));
      else p.looseQtyBase = round4(p.looseQtyBase + d);
      break;
    }
    case 'count': {
      const delta = round4(e.payload.countedBase - onHand(p));
      if (delta < 0) s.allocations.set(e.id, deduct(s, p, e.productId, e.id, -delta, false));
      else if (delta > 0) p.looseQtyBase = round4(p.looseQtyBase + delta);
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
        const b = a.batchId !== null ? p.batches.find((x) => x.id === a.batchId) : undefined;
        if (b !== undefined) b.qtyRemainingBase = round4(b.qtyRemainingBase + a.qtyBase);
        else if (a.batchId !== null) {
          // batch was fully used; bring it back with what we return
          p.batches.push({
            id: a.batchId,
            productId: e.productId,
            receivedAt: e.occurredAt,
            qtyReceivedBase: a.qtyBase,
            qtyRemainingBase: a.qtyBase,
            costPerBaseMinor: a.costPerBaseMinor,
          });
        } else p.looseQtyBase = round4(p.looseQtyBase + a.qtyBase);
      }
      s.issues = s.issues.filter((i) => i.eventId !== target);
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

export function project(events: StockEvent[]): ProjectionState {
  const state = emptyState();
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
    const batchValue = p.batches.reduce(
      (t, b) => t + b.qtyRemainingBase * (b.costPerBaseMinor ?? p.lastCostPerBaseMinor ?? 0),
      0,
    );
    const looseValue = Math.max(p.looseQtyBase, 0) * (p.lastCostPerBaseMinor ?? 0);
    out.push({
      productId,
      qtyOnHandBase: onHand(p),
      looseQtyBase: p.looseQtyBase,
      nearestExpiry: expiries[0],
      valueMinor: Math.round(batchValue + looseValue),
      lastCostPerBaseMinor: p.lastCostPerBaseMinor,
    });
  }
  return out;
}

export function allBatches(s: ProjectionState): Batch[] {
  return [...s.products.values()].flatMap((p) => p.batches);
}

export function costOfAllocations(allocs: Allocation[] | undefined): number {
  return Math.round((allocs ?? []).reduce((t, a) => t + a.qtyBase * (a.costPerBaseMinor ?? 0), 0));
}
