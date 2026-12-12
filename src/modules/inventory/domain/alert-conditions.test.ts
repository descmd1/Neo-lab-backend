import { describe, expect, it } from 'vitest';
import {
  NEAR_EXPIRY_DAYS,
  computeAlertConditions,
  daysToExpiry,
  isLowStock,
  isNearExpiry,
  lowStockKey,
  nearExpiryKey,
} from './alert-conditions.js';
import type { ProductWithUnits, StockEvent } from './contract.js';
import { localDate } from './dates.js';
import { project } from './projection.js';

const P = '00000000-0000-4000-8000-0000000000a1';
const U = 'unit-1';
const product = (over: Partial<ProductWithUnits> = {}): ProductWithUnits =>
  ({
    id: P,
    name: 'Milk',
    reorderLevelBase: 5,
    units: [{ id: U, name: 'kg', factor: 1, isBase: true }],
    ...over,
  }) as unknown as ProductWithUnits;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = { businessId: 'b', productId: P, deviceId: 'd', userId: 'u' };
const at = (minute: number): string => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();
const stockIn = (n: number, qty: number, expiryDate?: string): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'stock_in',
  occurredAt: at(n),
  payload: {
    batchId: `batch-${n}`,
    unitId: U,
    qty,
    qtyBase: qty,
    ...(expiryDate === undefined ? {} : { expiryDate }),
  },
});
const sale = (n: number, qty: number): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'sale',
  occurredAt: at(n),
  payload: { unitId: U, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
const conditions = (events: StockEvent[], today: string, products = [product()]) =>
  computeAlertConditions({ products, state: project(events), today });

describe('low-stock rule', () => {
  it('is on only strictly below the reorder level (11 and exactly 10 against 10: no; 9: yes)', () => {
    expect(isLowStock(11, 10)).toBe(false);
    expect(isLowStock(10, 10)).toBe(false);
    expect(isLowStock(9, 10)).toBe(true);
    expect(isLowStock(5.000001, 5)).toBe(false);
    expect(isLowStock(5, 5)).toBe(false);
    expect(isLowStock(4.999999, 5)).toBe(true);
    expect(isLowStock(0, 5)).toBe(true);
  });

  it('never fires for a product with no reorder level', () => {
    expect(isLowStock(0, 0)).toBe(false);
    expect(conditions([], '2030-01-01', [product({ reorderLevelBase: 0 })])).toEqual([]);
  });

  it('uses the replayed quantity on hand and six-decimal quantities', () => {
    // 10 - 4.999999 = 5.000001, just above the level of 5: no alert
    expect(conditions([stockIn(1, 10), sale(2, 4.999999)], '2030-01-01')).toEqual([]);
    // exactly on the level: no alert
    expect(conditions([stockIn(1, 10), sale(2, 5)], '2030-01-01')).toEqual([]);
    // 10 - 5.000001 = 4.999999, just below: alert
    const out = conditions([stockIn(1, 10), sale(2, 5.000001)], '2030-01-01');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ key: lowStockKey(P), kind: 'low_stock', productId: P });
    expect(out[0]?.message).toBe('Milk is low: 4.999999 kg left');
  });

  it('reports a product with no stock events at all (nothing on hand) as low', () => {
    expect(conditions([], '2030-01-01').map((c) => c.kind)).toEqual(['low_stock']);
  });

  it('skips an archived product', () => {
    expect(
      conditions([], '2030-01-01', [product({ deletedAt: '2030-01-01T00:00:00.000Z' })]),
    ).toEqual([]);
  });
});

describe('near-expiry window', () => {
  const today = '2030-01-10';
  it('is three whole local days, counted from today', () => {
    expect(NEAR_EXPIRY_DAYS).toBe(3);
    expect(daysToExpiry(today, '2030-01-10')).toBe(0);
    expect(daysToExpiry(today, '2030-01-13')).toBe(3);
    expect(daysToExpiry(today, '2030-01-09')).toBe(-1);
  });

  it('includes exactly three days, excludes four', () => {
    expect(isNearExpiry(today, '2030-01-13')).toBe(true);
    expect(isNearExpiry(today, '2030-01-14')).toBe(false);
  });

  it('includes today and an already expired date', () => {
    expect(isNearExpiry(today, '2030-01-10')).toBe(true);
    expect(isNearExpiry(today, '2029-12-01')).toBe(true);
  });

  it('crosses month and year ends by calendar day, not by 24 h blocks', () => {
    expect(isNearExpiry('2030-12-30', '2031-01-02')).toBe(true);
    expect(isNearExpiry('2030-12-30', '2031-01-03')).toBe(false);
    expect(isNearExpiry('2032-02-27', '2032-03-01')).toBe(true); // leap year: 2 days
    expect(isNearExpiry('2032-02-26', '2032-03-01')).toBe(false); // 4 days
  });

  it('judges the date in the business timezone, not UTC', () => {
    // 23:30 UTC on 1 Jan is already 2 Jan in Lagos (UTC+1)
    const now = new Date('2030-01-01T23:30:00.000Z');
    const lagos = localDate(now, 'Africa/Lagos');
    const utc = localDate(now, 'UTC');
    expect([lagos, utc]).toEqual(['2030-01-02', '2030-01-01']);
    expect(isNearExpiry(lagos, '2030-01-05')).toBe(true); // 3 days for the shop
    expect(isNearExpiry(utc, '2030-01-05')).toBe(false); // would be 4 in UTC
    // and the other way round, west of UTC
    const west = new Date('2030-01-02T02:00:00.000Z');
    expect(localDate(west, 'America/New_York')).toBe('2030-01-01');
  });

  it('turns on exactly when the local day rolls over (Africa/Lagos)', () => {
    const before = localDate(new Date('2030-01-01T22:59:59.999Z'), 'Africa/Lagos');
    const after = localDate(new Date('2030-01-01T23:00:00.000Z'), 'Africa/Lagos');
    expect([before, after]).toEqual(['2030-01-01', '2030-01-02']);
    expect(isNearExpiry(before, '2030-01-05')).toBe(false);
    expect(isNearExpiry(after, '2030-01-05')).toBe(true);
  });
});

describe('near-expiry conditions from batches', () => {
  const today = '2030-01-10';
  const only = (events: StockEvent[]) =>
    conditions(events, today, [product({ reorderLevelBase: 0 })]);

  it('reports a batch inside the window with its day count in the message', () => {
    const out = only([stockIn(1, 8, '2030-01-12')]);
    expect(out).toEqual([
      {
        key: nearExpiryKey('batch-1'),
        kind: 'near_expiry',
        productId: P,
        batchId: 'batch-1',
        message: 'Milk: 8 kg expire in 2 d',
      },
    ]);
  });

  it('words today and expired batches, and keeps an expired batch while it holds stock', () => {
    expect(only([stockIn(1, 8, '2030-01-10')])[0]?.message).toBe('Milk: 8 kg expires today');
    expect(only([stockIn(1, 8, '2030-01-01')])[0]?.message).toBe('Milk: 8 kg expired');
  });

  it('ignores a batch four days out, with no expiry date, or with nothing left', () => {
    expect(only([stockIn(1, 8, '2030-01-14')])).toEqual([]);
    expect(only([stockIn(1, 8)])).toEqual([]);
    expect(only([stockIn(1, 8, '2030-01-11'), sale(2, 8)])).toEqual([]);
  });

  it('reports each near batch separately and a low product alongside', () => {
    const events = [stockIn(1, 2, '2030-01-11'), stockIn(2, 1, '2030-01-12')];
    const out = conditions(events, today);
    expect(out.map((c) => c.key).sort()).toEqual(
      [lowStockKey(P), nearExpiryKey('batch-1'), nearExpiryKey('batch-2')].sort(),
    );
  });

  it('does not change the events or allocate expired stock while evaluating', () => {
    const events = [stockIn(1, 8, '2030-01-01')];
    const before = JSON.stringify(events);
    only(events);
    expect(JSON.stringify(events)).toBe(before);
  });
});
