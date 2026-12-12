import { describe, expect, it } from 'vitest';
import {
  formatMinor,
  lastCompletedWeek,
  rangeDays,
  rankSlowMovers,
  rankTopSellers,
  weekContaining,
  weekdayMondayFirst,
  type ProductFigureRow,
} from './report-rules.js';

const row = (name: string, salesMinor: number, qtyBase = 0, id = name): ProductFigureRow => ({
  productId: id,
  name,
  qtyBase,
  baseUnitName: 'kg',
  salesMinor,
});

describe('business week (Monday to Sunday, local days)', () => {
  it('numbers weekdays Monday first', () => {
    expect(weekdayMondayFirst('2030-01-07')).toBe(0); // Monday
    expect(weekdayMondayFirst('2030-01-13')).toBe(6); // Sunday
  });
  it('finds the week containing any day, across month and year ends', () => {
    expect(weekContaining('2030-01-10')).toEqual({ from: '2030-01-07', to: '2030-01-13' });
    expect(weekContaining('2030-01-07')).toEqual({ from: '2030-01-07', to: '2030-01-13' });
    expect(weekContaining('2030-01-13')).toEqual({ from: '2030-01-07', to: '2030-01-13' });
    expect(weekContaining('2030-01-02')).toEqual({ from: '2029-12-31', to: '2030-01-06' });
    expect(weekContaining('2028-02-29')).toEqual({ from: '2028-02-28', to: '2028-03-05' });
  });
  it('the last completed week never includes today', () => {
    expect(lastCompletedWeek('2030-03-20')).toEqual({ from: '2030-03-11', to: '2030-03-17' });
    // on a Monday the week that just ended is the previous one
    expect(lastCompletedWeek('2030-03-18')).toEqual({ from: '2030-03-11', to: '2030-03-17' });
    // on a Sunday the running week is not complete
    expect(lastCompletedWeek('2030-03-17')).toEqual({ from: '2030-03-04', to: '2030-03-10' });
  });
  it('counts the days of a range, both ends included', () => {
    expect(rangeDays('2030-01-01', '2030-01-01')).toBe(1);
    expect(rangeDays('2030-01-01', '2030-12-31')).toBe(365);
  });
});

describe('formatMinor (integer arithmetic only)', () => {
  it('formats with the currency exponent', () => {
    expect(formatMinor(123456, 2)).toBe('1234.56');
    expect(formatMinor(5, 2)).toBe('0.05');
    expect(formatMinor(0, 2)).toBe('0.00');
    expect(formatMinor(-5, 2)).toBe('-0.05');
    expect(formatMinor(-100, 2)).toBe('-1.00');
    expect(formatMinor(1234, 0)).toBe('1234');
  });
  it('is exact for the largest safe integer, where a float division is not', () => {
    expect(formatMinor(Number.MAX_SAFE_INTEGER, 2)).toBe('90071992547409.91');
    expect(formatMinor(9007199254740993n, 2)).toBe('90071992547409.93');
  });
});

describe('ranking', () => {
  it('ranks top sellers by sales value, then quantity, then name, then id', () => {
    const rows = [
      row('Garri', 5000, 10),
      row('Rice', 9000, 3),
      row('Beans', 5000, 12),
      row('Egusi', 5000, 12, 'b'),
      row('Egusi', 5000, 12, 'a'),
      row('Unsold', 0, 0),
    ];
    expect(rankTopSellers(rows, 10).map((r) => `${r.name}:${r.productId}`)).toEqual([
      'Rice:Rice',
      'Beans:Beans',
      'Egusi:a',
      'Egusi:b',
      'Garri:Garri',
    ]);
    expect(rankTopSellers(rows, 2)).toHaveLength(2);
  });
  it('ranks slow movers fewest sales first, products with no sales leading', () => {
    const rows = [row('Rice', 9000, 3), row('Yam', 0, 0), row('Beans', 0, 0), row('Garri', 100, 1)];
    expect(rankSlowMovers(rows, 3).map((r) => r.name)).toEqual(['Beans', 'Yam', 'Garri']);
  });
  it('does not change the input order', () => {
    const rows = [row('B', 2), row('A', 1)];
    rankSlowMovers(rows, 5);
    expect(rows.map((r) => r.name)).toEqual(['B', 'A']);
  });
});
