/**
 * Exact decimal string for a quantity held as a double (D-053: new quantity contracts use decimal
 * strings). Quantities are kept at 6 places (D-004), so `toFixed(6)` is exact for them; trailing
 * zeros are removed ("7", "0.25", "-3.5").
 */
export function quantityString(n: number): string {
  const s = n.toFixed(6);
  const trimmed = s.replace(/0+$/, '').replace(/\.$/, '');
  return trimmed === '-0' ? '0' : trimmed;
}

/**
 * A six-decimal quantity as whole micro-units, exactly, from its decimal text (`12.5` is
 * 12500000n). This is a quantity conversion, not money: the costing code (money.ts) takes it from
 * here so that it never touches a float itself.
 */
export function toMicro(qty: number): bigint {
  const text = qty.toFixed(6);
  const negative = text.startsWith('-');
  const micro = BigInt((negative ? text.slice(1) : text).replace('.', ''));
  return negative ? -micro : micro;
}
