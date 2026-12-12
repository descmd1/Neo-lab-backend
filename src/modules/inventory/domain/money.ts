/**
 * Exact money arithmetic for costing (D-005, approved 2026-12-12). Every amount is an integer in
 * minor units held as a bigint, and every quantity is converted to whole micro-units (six decimal
 * places, D-004) before it is multiplied or divided. Nothing here uses floating point: this file
 * is under the lint rule that bans Math.* and float parsing, and a unit test scans it.
 *
 * Rounding is half-up (0.5 goes up) and is applied once per step, to non-negative amounts only.
 */

import { toMicro } from './decimal.js';

export { toMicro };
export const MICRO = 1_000_000n;

/** `round_half_up(numerator / denominator)` for a non-negative numerator and a positive denominator. */
export function divHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n || numerator < 0n)
    throw new RangeError('divHalfUp needs num >= 0, den > 0');
  return (numerator * 2n + denominator) / (denominator * 2n);
}

/** A whole number of minor units from a JSON number that the schema already limits to integers. */
export function minorFrom(n: number): bigint {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new RangeError('money must be a non-negative integer');
  return BigInt(n);
}

/** A bigint amount as a JSON number, refusing anything a number could not carry exactly. */
export function minorToNumber(m: bigint): number {
  const n = Number(m);
  if (!Number.isSafeInteger(n)) throw new RangeError('amount too large for a JSON number');
  return n;
}

/**
 * The total paid for a delivery: `totalCostMinor` when given; else the price per unit entered times
 * the quantity entered, rounded half-up once; else unknown (null). Never estimated.
 */
export function deliveryTotalMinor(p: {
  qty: number;
  totalCostMinor?: number | undefined;
  costPerUnitMinor?: number | undefined;
}): bigint | null {
  if (p.totalCostMinor !== undefined) return minorFrom(p.totalCostMinor);
  if (p.costPerUnitMinor !== undefined)
    return divHalfUp(minorFrom(p.costPerUnitMinor) * toMicro(p.qty), MICRO);
  return null;
}

/**
 * Cost state of one delivery batch. `usedCostMinor` is the cost already drawn out of it; what is
 * left, `total - usedCostMinor`, is its value. The cost used after `usedMicro` of `receivedMicro`
 * has gone is `round_half_up(total x usedMicro / receivedMicro)` (cumulative rounding), so every
 * draw is the difference of two cumulative figures and the draws of a batch always add up to its
 * total exactly, however many there are, and the draw that empties it takes the exact remainder.
 */
export interface BatchCost {
  totalMinor: bigint | null;
  receivedMicro: bigint;
  usedMicro: bigint;
  usedCostMinor: bigint;
}

export function newBatchCost(totalMinor: bigint | null, receivedMicro: bigint): BatchCost {
  return { totalMinor, receivedMicro, usedMicro: 0n, usedCostMinor: 0n };
}

/** Takes `takeMicro` out of the batch. Returns the cost of that draw, or null when the batch has no cost. */
export function drawCost(c: BatchCost, takeMicro: bigint): bigint | null {
  const newUsed = c.usedMicro + takeMicro;
  c.usedMicro = newUsed;
  if (c.totalMinor === null) return null;
  const cumulative = divHalfUp(c.totalMinor * newUsed, c.receivedMicro);
  // an undone earlier draw can leave the running cost one unit above the cumulative figure: never
  // go backwards, and never exceed the total
  let next = cumulative > c.usedCostMinor ? cumulative : c.usedCostMinor;
  if (next > c.totalMinor) next = c.totalMinor;
  const cost = next - c.usedCostMinor;
  c.usedCostMinor = next;
  return cost;
}

/** Puts a draw back (a voided sale): exactly the quantity and cost it took. */
export function undrawCost(c: BatchCost, micro: bigint, cost: bigint | null): void {
  c.usedMicro -= micro;
  if (c.usedMicro < 0n) c.usedMicro = 0n;
  if (cost !== null) {
    c.usedCostMinor -= cost;
    if (c.usedCostMinor < 0n) c.usedCostMinor = 0n;
  }
}

/** What is left of a known-cost batch, in minor units; null when the batch has no cost. */
export function remainingCost(c: BatchCost): bigint | null {
  return c.totalMinor === null ? null : c.totalMinor - c.usedCostMinor;
}

/** Basis points (1/100 of a percent), half-up: `part / whole`. Null when `whole` is not positive. */
export function basisPoints(part: bigint, whole: bigint): bigint | null {
  if (whole <= 0n) return null;
  if (part < 0n) return -divHalfUp(-part * 10_000n, whole);
  return divHalfUp(part * 10_000n, whole);
}

/** `1234` basis points as '12.3' (one decimal, half-up already applied on the whole figure). */
export function formatPercent(bps: bigint): string {
  const tenths = bps < 0n ? -divHalfUp(-bps, 10n) : divHalfUp(bps, 10n);
  const neg = tenths < 0n;
  const abs = neg ? -tenths : tenths;
  return `${neg ? '-' : ''}${abs / 10n}.${abs % 10n}`;
}
