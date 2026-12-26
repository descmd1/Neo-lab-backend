import { describe, expect, it } from 'vitest';
import { saleTotalMatches } from './sale-total.js';

const sale = (unitPriceMinor: number, qty: number, totalMinor: number) =>
  saleTotalMatches({ unitPriceMinor, qty, totalMinor });

describe('saleTotalMatches (D-005)', () => {
  it('accepts the price times the quantity, at any price the attendant charged', () => {
    expect(sale(2000, 3, 6000)).toBe(true);
    expect(sale(1500, 3, 4500)).toBe(true); // discounted unit price
    expect(sale(0, 2, 0)).toBe(true);
    expect(sale(999, 0.000001, 0)).toBe(true);
  });

  it('accepts either side of an exact half, and what floating point makes of it', () => {
    expect(sale(5, 0.5, 2)).toBe(true);
    expect(sale(5, 0.5, 3)).toBe(true);
    expect(sale(100, 1.005, Math.round(100 * 1.005))).toBe(true);
  });

  it('refuses a total that is not the price times the quantity', () => {
    expect(sale(2000, 3, 0)).toBe(false);
    expect(sale(2000, 3, 5999)).toBe(false);
    expect(sale(2000, 3, 6001)).toBe(false);
    expect(sale(3, 0.5, 3)).toBe(false);
  });

  it('stays exact for amounts beyond floating-point precision', () => {
    expect(sale(1_000_000_000_000, 999.999999, 999_999_999_000_000)).toBe(true);
    expect(sale(1_000_000_000_000, 999.999999, 999_999_999_000_001)).toBe(false);
  });
});
