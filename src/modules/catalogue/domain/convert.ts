/**
 * Exact unit conversion (D-004). Quantities and factors are decimals with at most 6 places
 * (numeric(20,6) in the database), so they are handled as integers scaled by 10^6 and never as
 * JavaScript floats. Factors are per product: `factor` is how many base units one of that unit is.
 */

const SCALE = 1_000_000n;
const DECIMAL = /^(\d{1,14})(?:\.(\d{1,6}))?$/;

/** Parses a non-negative decimal string (at most 6 places) into a scaled integer, or undefined. */
export function parseDecimal(text: string): bigint | undefined {
  const m = DECIMAL.exec(text.trim());
  if (m === null) return undefined;
  const whole = BigInt(m[1] ?? '0');
  const frac = BigInt((m[2] ?? '').padEnd(6, '0'));
  return whole * SCALE + frac;
}

/** Formats a scaled integer as a decimal string without trailing zeros ("200", "0.005"). */
export function formatDecimal(value: bigint): string {
  const whole = value / SCALE;
  const frac = (value % SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole.toString()}.${frac}`;
}

/** qty x factor, rounded half-up at 6 places: the quantity in base units. */
export function toBase(qty: bigint, factor: bigint): bigint {
  return roundDiv(qty * factor, SCALE);
}

/**
 * Converts `qty` of a unit with `fromFactor` into a unit with `toFactor` (both are base units per
 * one of that unit). Rounds half-up at 6 places. `toFactor` must be positive.
 */
export function convertQuantity(qty: bigint, fromFactor: bigint, toFactor: bigint): bigint {
  if (toFactor <= 0n) throw new RangeError('toFactor must be positive');
  return roundDiv(qty * fromFactor, toFactor);
}

function roundDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n);
}
