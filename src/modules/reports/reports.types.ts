import type { SpoilageReason } from '../inventory/domain/contract.js';
import type { MarginFigures } from './domain/costing-report.js';

/**
 * Response contracts of the P0 reports (Prompt 8, D-067). Money is an integer in minor units and
 * quantities are exact decimal strings in the product base unit (D-055), except in the legacy
 * `ReportSummary`, which keeps the numbers it always had.
 */
/**
 * Retained as an empty list so clients written against the first Prompt 8 build keep working.
 * Nothing is withheld any more: D-005 was approved on 2026-12-12 and costing is exact.
 */
export interface WithheldFigure {
  figure: string;
  reason: string;
  decision: string;
}

export interface DailySales {
  date: string;
  salesMinor: number;
  salesCount: number;
}

export interface SalesReport {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  /** sum of the recorded sale totals in the period, voided sales excluded */
  salesMinor: number;
  salesCount: number;
  voidedSalesCount: number;
  voidedSalesMinor: number;
  daily: DailySales[];
  generatedAt: string;
}

export interface ProductFigureView {
  rank: number;
  productId: string;
  name: string;
  baseUnitName: string;
  qtyBase: string;
  salesMinor: number;
  /** slow movers only: quantity on hand now */
  onHandBase?: string;
}

export interface MoversReport {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  rankedBy: 'sales_value';
  topSellers: ProductFigureView[];
  slowMovers: ProductFigureView[];
  generatedAt: string;
}

export interface WasteLine {
  productId: string;
  name: string;
  baseUnitName: string;
  qtyBase: string;
  /** exact cost of the part of this loss whose cost is known, in minor units */
  valueMinor: number;
  /** quantity of this loss with no known cost (never valued) */
  unvaluedQtyBase: string;
}

export interface WasteGroup {
  /** a recorded loss (`spoilage`), a negative stock adjustment, or a count below expected (`count`) */
  source: 'spoilage' | 'adjustment' | 'count';
  reason: string;
  eventCount: number;
  /** exact value of the known-cost part of these losses */
  valueMinor: number;
  /** false when some of the quantity has no known cost */
  complete: boolean;
  products: WasteLine[];
}

export interface WasteReport {
  from: string;
  to: string;
  timezone: string;
  groups: WasteGroup[];
  /** known-cost value of all losses in the period; see `complete` */
  valueMinor: number;
  complete: boolean;
  currency: string;
  withheld: WithheldFigure[];
  generatedAt: string;
}

export interface ReorderItem {
  productId: string;
  name: string;
  baseUnitName: string;
  onHandBase: string;
  reorderLevelBase: string;
}

export interface WeeklySummary {
  week: { from: string; to: string };
  timezone: string;
  currency: string;
  sales: SalesReport;
  topSellers: ProductFigureView[];
  margin: MarginReport;
  waste: WasteGroup[];
  wasteValueMinor: number;
  /** the position at generation time, not at the end of the week */
  reorder: ReorderItem[];
  withheld: WithheldFigure[];
  generatedAt: string;
}

/** The report the PWA already knew (`GET /reports/summary`). Cost figures are exact (D-068). */
export interface ReportSummary {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  salesMinor: number;
  salesCount: number;
  daily: { date: string; salesMinor: number }[];
  topSellers: {
    productId: string;
    name: string;
    qtyBase: number;
    baseUnitName: string;
    salesMinor: number;
  }[];
  slowMovers: {
    productId: string;
    name: string;
    qtyBase: number;
    baseUnitName: string;
    salesMinor: number;
  }[];
  wasteByReason: { reason: SpoilageReason; count: number; valueMinor: number }[];
  reorder: {
    productId: string;
    name: string;
    onHandBase: number;
    reorderLevelBase: number;
    baseUnitName: string;
  }[];
  margin: MarginReport;
  stockValue: { valueMinor: number; complete: boolean };
  /*
   * Flat copies of figures above, under the names the PWA reads (D-077). All are cost figures: they are on the
   * cost-redaction list, and the route needs `report.view`.
   */
  /** `margin.grossMarginMinor`; absent when there were sales but none has a known cost */
  grossProfitMinor?: number;
  /** `margin.grossMarginBps / 100`, a percentage of the COSTED sales; absent when there are none to divide by */
  marginPct?: number;
  /** known cost of every loss in the period (spoilage, downward adjustments, count shortfalls), as in the weekly report */
  wasteValueMinor: number;
  /** `stockValue.valueMinor`; see `stockValue.complete` */
  stockValueMinor: number;
  withheld: WithheldFigure[];
  generatedAt: string;
}

export type MarginReport = MarginFigures & {
  from: string;
  to: string;
  timezone: string;
  currency: string;
  generatedAt: string;
};

export interface StockValueProduct {
  productId: string;
  name: string;
  baseUnitName: string;
  onHandBase: string;
  /** exact cost still held in batches with a recorded cost */
  valueMinor: number;
  /** quantity on hand with no recorded cost: a quantity, never a value */
  unvaluedQtyBase: string;
  /** sold beyond recorded stock and not yet covered */
  shortBase: string;
}

export interface StockValueReport {
  currency: string;
  asOf: string;
  /** exact cost of stock held in batches with a recorded cost */
  valueMinor: number;
  /** true only when no live product holds stock without a cost or is short */
  complete: boolean;
  unvaluedProductCount: number;
  shortProductCount: number;
  products: StockValueProduct[];
}
