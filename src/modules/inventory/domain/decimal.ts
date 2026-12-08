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
