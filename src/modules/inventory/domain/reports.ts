import type { ProductWithUnits, ReportSummary, SpoilageReason, StockEvent } from './contract.js';
import { addDays, daysBetween, localDate } from './dates.js';
import {
  baseUnit,
  costOfAllocations,
  onHand,
  round4,
  stockLevels,
  type ProjectionState,
} from './projection.js';

/**
 * Report figures from the event log and its projection (BE-19). Port of the PWA's
 * `src/lib/domain/reports.ts`, with days computed in the business time zone.
 */
export function buildReport(args: {
  from: string;
  to: string;
  currency: string;
  timeZone: string;
  events: StockEvent[];
  products: ProductWithUnits[];
  state: ProjectionState;
  now: Date;
}): ReportSummary {
  const { from, to, currency, timeZone, events, products, state } = args;
  const dayOf = (iso: string) => localDate(new Date(iso), timeZone);
  const byId = new Map(products.map((p) => [p.id, p]));
  const daily = new Map<string, number>();
  for (let i = 0; i <= daysBetween(from, to); i++) daily.set(addDays(from, i), 0);

  let salesMinor = 0;
  let salesCount = 0;
  let costOfSales = 0;
  let waste = 0;
  const perProduct = new Map<string, { qty: number; sales: number }>();
  const wasteByReason = new Map<SpoilageReason, { valueMinor: number; count: number }>();

  for (const e of events) {
    const d = dayOf(e.occurredAt);
    if (d < from || d > to) continue;
    if (e.type === 'sale' && !state.voidedSales.has(e.id)) {
      salesMinor += e.payload.totalMinor;
      salesCount += 1;
      costOfSales += costOfAllocations(state.allocations.get(e.id));
      daily.set(d, (daily.get(d) ?? 0) + e.payload.totalMinor);
      const pp = perProduct.get(e.productId) ?? { qty: 0, sales: 0 };
      pp.qty = round4(pp.qty + e.payload.qtyBase);
      pp.sales += e.payload.totalMinor;
      perProduct.set(e.productId, pp);
    }
    if (e.type === 'spoilage') {
      const v = costOfAllocations(state.allocations.get(e.id));
      waste += v;
      const w = wasteByReason.get(e.payload.reason) ?? { valueMinor: 0, count: 0 };
      w.valueMinor += v;
      w.count += 1;
      wasteByReason.set(e.payload.reason, w);
    }
  }

  const live = products.filter((p) => p.deletedAt === undefined);
  const fig = (p: ProductWithUnits) => {
    const pp = perProduct.get(p.id) ?? { qty: 0, sales: 0 };
    return {
      productId: p.id,
      name: p.name,
      qtyBase: pp.qty,
      baseUnitName: baseUnit(p.units)?.name ?? '',
      salesMinor: pp.sales,
    };
  };
  const topSellers = [...perProduct.keys()]
    .flatMap((id) => {
      const p = byId.get(id);
      return p === undefined ? [] : [fig(p)];
    })
    .sort((a, b) => b.salesMinor - a.salesMinor)
    .slice(0, 5);
  const slowMovers = live
    .filter((p) => onHand(state.products.get(p.id)) > 0)
    .map(fig)
    .sort((a, b) => a.salesMinor - b.salesMinor)
    .slice(0, 5);
  const reorder = live
    .map((p) => ({ p, qty: onHand(state.products.get(p.id)) }))
    .filter(({ p, qty }) => p.reorderLevelBase > 0 && qty <= p.reorderLevelBase)
    .sort((a, b) => a.qty / a.p.reorderLevelBase - b.qty / b.p.reorderLevelBase)
    .map(({ p, qty }) => ({
      productId: p.id,
      name: p.name,
      onHandBase: qty,
      reorderLevelBase: p.reorderLevelBase,
      baseUnitName: baseUnit(p.units)?.name ?? '',
    }));

  const liveIds = new Set(live.map((p) => p.id));
  const stockValue = stockLevels(state)
    .filter((l) => liveIds.has(l.productId))
    .reduce((t, l) => t + (l.valueMinor ?? 0), 0);
  const gross = salesMinor - costOfSales;

  return {
    from,
    to,
    currency,
    salesMinor,
    salesCount,
    costOfSalesMinor: costOfSales,
    grossProfitMinor: gross,
    marginPct: salesMinor !== 0 ? Math.round((gross / salesMinor) * 1000) / 10 : 0,
    wasteValueMinor: waste,
    stockValueMinor: stockValue,
    daily: [...daily.entries()].map(([date, v]) => ({ date, salesMinor: v })),
    topSellers,
    slowMovers,
    wasteByReason: [...wasteByReason.entries()]
      .map(([reason, w]) => ({ reason, ...w }))
      .sort((a, b) => b.valueMinor - a.valueMinor),
    reorder,
    generatedAt: args.now.toISOString(),
  };
}

function csvCell(v: unknown): string {
  const s =
    v === null || v === undefined
      ? ''
      : typeof v === 'string'
        ? v
        : typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : JSON.stringify(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: unknown[][]): string {
  // BOM so Excel opens UTF-8 (₦, £) correctly
  return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
