import { addDays, daysBetween } from '../../inventory/domain/dates.js';

/**
 * Pure rules of the P0 reports (Prompt 8, D-067). No clock, no database, no floating-point money:
 * every amount is an integer in minor units and is only ever added, never multiplied or divided.
 */

/** Longest period a report or export may cover, in calendar days, both ends included. */
export const MAX_REPORT_DAYS = 366;

export function rangeDays(from: string, to: string): number {
  return daysBetween(from, to) + 1;
}

/** 0 = Monday ... 6 = Sunday, for a 'YYYY-MM-DD' calendar date (no zone is involved). */
export function weekdayMondayFirst(date: string): number {
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return (js + 6) % 7;
}

/**
 * The business week that contains `date`: Monday to Sunday, both ends inclusive. The week is a run
 * of local calendar days in the business time zone, never a UTC week.
 */
export function weekContaining(date: string): { from: string; to: string } {
  const from = addDays(date, -weekdayMondayFirst(date));
  return { from, to: addDays(from, 6) };
}

/** The most recent week that has fully ended before `today` (the local date of the business). */
export function lastCompletedWeek(today: string): { from: string; to: string } {
  return weekContaining(addDays(today, -7));
}

/**
 * Formats integer minor units as a decimal string using integer arithmetic only: 123456 with
 * exponent 2 is '1234.56', -5 is '-0.05'. All supported currencies have a fixed exponent.
 */
export function formatMinor(minor: number | bigint, exponent: number): string {
  const v = BigInt(minor);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  if (exponent === 0) return `${neg ? '-' : ''}${abs}`;
  const scale = 10n ** BigInt(exponent);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(exponent, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

export interface ProductFigureRow {
  productId: string;
  name: string;
  qtyBase: number;
  baseUnitName: string;
  salesMinor: number;
}

/**
 * Ranking metric: sales value (sum of the recorded sale totals, voided sales excluded) in the
 * period. Quantities of different products are in different base units and cannot be compared, so
 * the quantity is only a tie-break. Equal figures never share a rank: ties break by larger
 * quantity (top) or smaller quantity (slow), then name, then product id, so the order is total and
 * repeatable.
 */
function byNameThenId(a: ProductFigureRow, b: ProductFigureRow): number {
  const n = a.name.localeCompare(b.name, 'en');
  return n !== 0 ? n : a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0;
}

export function rankTopSellers(rows: ProductFigureRow[], limit: number): ProductFigureRow[] {
  return rows
    .filter((r) => r.salesMinor > 0 || r.qtyBase > 0)
    .sort((a, b) => b.salesMinor - a.salesMinor || b.qtyBase - a.qtyBase || byNameThenId(a, b))
    .slice(0, limit);
}

/** Slow movers: live products that hold stock, fewest sales first; products with no sales lead. */
export function rankSlowMovers(rows: ProductFigureRow[], limit: number): ProductFigureRow[] {
  return [...rows]
    .sort((a, b) => a.salesMinor - b.salesMinor || a.qtyBase - b.qtyBase || byNameThenId(a, b))
    .slice(0, limit);
}
