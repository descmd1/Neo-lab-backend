/**
 * D-005: a sale line's total is `round_half_up(unitPriceMinor x qty)`. Quantities have at most six
 * decimal places (D-004), so the product is exact in millionths of a minor unit. A difference of up
 * to half a minor unit is accepted either way: the phone rounds with floating point, which lands on
 * the other side of an exact half for some quantities.
 */
export function saleTotalMatches(sale: {
  qty: number;
  unitPriceMinor: number;
  totalMinor: number;
}): boolean {
  const exact = BigInt(sale.unitPriceMinor) * BigInt(Math.round(sale.qty * 1_000_000));
  const difference = BigInt(sale.totalMinor) * 1_000_000n - exact;
  return difference <= 500_000n && difference >= -500_000n;
}
