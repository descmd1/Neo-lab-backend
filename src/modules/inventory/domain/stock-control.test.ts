import { describe, expect, it } from 'vitest';
import { stockEventSchema, hasAtMostSixDecimals } from '../schemas.js';
import type { Batch, StockEvent } from './contract.js';
import { quantityString } from './decimal.js';
import { expiryJudgedAt, fefoOrder, onHand, project, round6, sortEvents } from './projection.js';

const P = 'product-1';
const U = 'unit-1';
const base = { businessId: 'b', productId: P, deviceId: 'd', userId: 'u' };
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (minute: number): string => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();

const stockIn = (
  n: number,
  minute: number,
  qty: number,
  extra: { expiryDate?: string; cost?: number } = {},
): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'stock_in',
  occurredAt: at(minute),
  payload: {
    batchId: `batch-${n}`,
    unitId: U,
    qty,
    qtyBase: qty,
    ...(extra.cost !== undefined ? { totalCostMinor: extra.cost } : {}),
    ...(extra.expiryDate !== undefined ? { expiryDate: extra.expiryDate } : {}),
  },
});
const sale = (n: number, minute: number, qty: number): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'sale',
  occurredAt: at(minute),
  payload: { unitId: U, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
const spoil = (n: number, minute: number, qty: number, batchId?: string): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'spoilage',
  occurredAt: at(minute),
  payload: { unitId: U, qty, qtyBase: qty, reason: 'expired', ...(batchId ? { batchId } : {}) },
});
const adjust = (n: number, minute: number, delta: number): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'adjustment',
  occurredAt: at(minute),
  payload: { qtyBaseDelta: delta, reason: 'correction' },
});
const count = (n: number, minute: number, counted: number): StockEvent => ({
  ...base,
  id: uuid(n),
  type: 'count',
  occurredAt: at(minute),
  payload: {
    countSessionId: 's',
    expectedBase: 0,
    countedBase: counted,
    unitId: U,
    countedQty: counted,
  },
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]),
  );
}
const batchOrder = (events: StockEvent[], eventId: string): (string | null)[] =>
  (project(events).allocations.get(eventId) ?? []).map((a) => a.batchId);

const batch = (id: string, receivedAt: string, expiryDate?: string): Batch => ({
  id,
  productId: P,
  receivedAt,
  qtyReceivedBase: 1,
  qtyRemainingBase: 1,
  ...(expiryDate !== undefined ? { expiryDate } : {}),
});

describe('FEFO ordering', () => {
  it('orders by expiry date, earliest first', () => {
    const order = fefoOrder([
      batch('mar', at(0), '2031-03-01'),
      batch('jan', at(1), '2031-01-01'),
      batch('feb', at(2), '2031-02-01'),
    ]).map((b) => b.id);
    expect(order).toEqual(['jan', 'feb', 'mar']);
  });

  it('puts batches without an expiry date after all dated ones, oldest delivery first', () => {
    const order = fefoOrder([
      batch('none-new', at(5)),
      batch('dated', at(9), '2040-01-01'),
      batch('none-old', at(1)),
    ]).map((b) => b.id);
    expect(order).toEqual(['dated', 'none-old', 'none-new']);
  });

  it('breaks an expiry tie by delivery time', () => {
    const order = fefoOrder([
      batch('newer', at(5), '2031-01-01'),
      batch('older', at(1), '2031-01-01'),
    ]).map((b) => b.id);
    expect(order).toEqual(['older', 'newer']);
  });

  it('breaks a full tie (same expiry, same delivery time) by replay order, in every arrival order', () => {
    const events = [
      stockIn(7, 0, 2, { expiryDate: '2031-01-01' }),
      stockIn(3, 0, 2, { expiryDate: '2031-01-01' }),
      stockIn(5, 0, 2, { expiryDate: '2031-01-01' }),
      sale(99, 10, 6),
    ];
    const seen = new Set<string>();
    for (const order of permutations(events)) seen.add(batchOrder(order, uuid(99)).join(','));
    expect([...seen]).toEqual(['batch-3,batch-5,batch-7']); // replay order is by event id on a tie
  });

  it('deducts across batches in FEFO order and skips exhausted ones', () => {
    const events = [
      stockIn(1, 0, 3, { expiryDate: '2031-02-01' }),
      stockIn(2, 1, 3, { expiryDate: '2031-01-01' }),
      sale(10, 10, 4),
      sale(11, 11, 3),
    ];
    expect(batchOrder(events, uuid(10))).toEqual(['batch-2', 'batch-1']);
    // batch-2 is exhausted, batch-1 has 2 left, and the 7th unit is a shortfall with no batch
    expect(batchOrder(events, uuid(11))).toEqual(['batch-1', null]);
    expect(onHand(project(events).products.get(P))).toBe(-1);
  });

  it('uses unbatched stock only after batches, and records the shortfall as no batch', () => {
    const events = [stockIn(1, 0, 2), adjust(2, 1, 3), sale(10, 10, 6)];
    const allocs = project(events).allocations.get(uuid(10)) ?? [];
    expect(allocs.map((a) => [a.batchId, a.qtyBase])).toEqual([
      ['batch-1', 2],
      [null, 4],
    ]);
    expect(onHand(project(events).products.get(P))).toBe(-1);
  });

  it('allocates the same way whatever order the events arrived in', () => {
    const events = [
      stockIn(1, 0, 5, { expiryDate: '2031-03-01' }),
      stockIn(2, 1, 5, { expiryDate: '2031-01-01' }),
      sale(10, 10, 7),
      spoil(11, 11, 2),
    ];
    const seen = new Set<string>();
    for (const order of permutations(events))
      seen.add(
        JSON.stringify([...project(order).allocations].sort(([a], [b]) => (a < b ? -1 : 1))),
      );
    expect(seen.size).toBe(1);
  });
});

describe('spoilage, adjustment and count calculations', () => {
  it('takes a loss from the named batch first, then FEFO', () => {
    const events = [
      stockIn(1, 0, 4, { expiryDate: '2031-01-01' }),
      stockIn(2, 1, 6, { expiryDate: '2031-06-01' }),
      spoil(10, 10, 8, 'batch-2'),
    ];
    const s = project(events);
    expect((s.allocations.get(uuid(10)) ?? []).map((a) => [a.batchId, a.qtyBase])).toEqual([
      ['batch-2', 6],
      ['batch-1', 2],
    ]);
  });

  it('a loss without a batch id, or naming a batch that is already empty, follows plain FEFO', () => {
    const events = [stockIn(1, 0, 4, { expiryDate: '2031-01-01' }), spoil(10, 10, 1, 'gone')];
    expect(batchOrder(events, uuid(10))).toEqual(['batch-1']);
    expect(
      batchOrder([stockIn(1, 0, 4, { expiryDate: '2031-01-01' }), spoil(10, 10, 1)], uuid(10)),
    ).toEqual(['batch-1']);
  });

  it('records the signed change of every kind of event', () => {
    const events = [
      stockIn(1, 0, 10),
      sale(2, 5, 3),
      spoil(3, 6, 1),
      adjust(4, 7, 2.5),
      adjust(5, 8, -0.5),
      count(6, 9, 6),
    ];
    const m = project(events).movements;
    const delta = (n: number): number | undefined => m.get(uuid(n))?.deltaBase;
    expect([delta(1), delta(2), delta(3), delta(4), delta(5)]).toEqual([10, -3, -1, 2.5, -0.5]);
    // on hand before the count: 10 - 3 - 1 + 2.5 - 0.5 = 8 ; counted 6
    expect(m.get(uuid(6))).toEqual({ deltaBase: -2, expectedBase: 8, countedBase: 6 });
  });

  it('calculates the variance at the count replay position, not at arrival', () => {
    const events = [stockIn(1, 0, 10), count(2, 20, 6), sale(3, 10, 3), sale(4, 30, 1)];
    const s = project(events);
    expect(s.movements.get(uuid(2))).toMatchObject({ expectedBase: 7, deltaBase: -1 });
    expect(onHand(s.products.get(P))).toBe(5); // 6 counted, 1 sold after
  });

  it('counts a positive variance as unbatched stock and a negative one through FEFO', () => {
    const up = project([stockIn(1, 0, 2), count(2, 5, 5)]);
    expect(up.products.get(P)?.looseQtyBase).toBe(3);
    const down = project([stockIn(1, 0, 5, { expiryDate: '2031-01-01' }), count(2, 5, 2)]);
    expect(down.allocations.get(uuid(2))?.map((a) => [a.batchId, a.qtyBase])).toEqual([
      ['batch-1', 3],
    ]);
  });

  it('is deterministic: replay order is the same for every arrival order', () => {
    const events = [
      stockIn(1, 0, 10),
      sale(2, 5, 3),
      adjust(3, 6, 1),
      count(4, 9, 6),
      spoil(5, 12, 1),
    ];
    const expected = sortEvents(events).map((e) => e.id);
    for (const order of permutations(events)) {
      expect(sortEvents(order).map((e) => e.id)).toEqual(expected);
      expect(onHand(project(order).products.get(P))).toBe(5);
    }
  });
});

describe('quantity precision (D-004)', () => {
  it('rounds half-up at six places', () => {
    expect(round6(0.1234565)).toBe(0.123457);
    expect(round6(0.1234564)).toBe(0.123456);
    expect(round6(2)).toBe(2);
  });

  it('keeps six decimal places through the projection', () => {
    const events = [stockIn(1, 0, 1), sale(2, 5, 0.000001), sale(3, 6, 0.123456)];
    expect(onHand(project(events).products.get(P))).toBe(0.876543);
  });

  it('formats quantities as exact decimal strings', () => {
    expect(quantityString(7)).toBe('7');
    expect(quantityString(0.25)).toBe('0.25');
    expect(quantityString(-3.5)).toBe('-3.5');
    expect(quantityString(0.000001)).toBe('0.000001');
    expect(quantityString(-0)).toBe('0');
    expect(quantityString(10)).toBe('10');
  });

  it('accepts at most six decimal places but tolerates binary float noise', () => {
    expect(hasAtMostSixDecimals(0.123456)).toBe(true);
    expect(hasAtMostSixDecimals(3 * 0.1)).toBe(true); // 0.30000000000000004
    expect(hasAtMostSixDecimals(0.1234567)).toBe(false);
    expect(hasAtMostSixDecimals(1.0000001)).toBe(false);
  });
});

describe('event validation', () => {
  const baseEvent = { id: uuid(1), productId: uuid(2), occurredAt: at(0) };
  const parse = (type: string, payload: Record<string, unknown>) =>
    stockEventSchema.safeParse({ ...baseEvent, type, payload });
  const unit = { unitId: uuid(3) };

  it('rejects more than six decimals, zero and negative quantities', () => {
    for (const q of [1.1234567, 0, -1]) {
      expect(parse('stock_in', { ...unit, batchId: uuid(4), qty: q, qtyBase: 1 }).success).toBe(
        false,
      );
      expect(parse('spoilage', { ...unit, qty: q, qtyBase: 1, reason: 'spoiled' }).success).toBe(
        false,
      );
    }
    expect(
      parse('stock_in', { ...unit, batchId: uuid(4), qty: 0.000001, qtyBase: 0.000001 }).success,
    ).toBe(true);
  });

  it('requires an adjustment reason, and a note for "other"', () => {
    expect(parse('adjustment', { qtyBaseDelta: 1 }).success).toBe(false);
    expect(parse('adjustment', { qtyBaseDelta: 1, reason: 'other' }).success).toBe(false);
    expect(parse('adjustment', { qtyBaseDelta: 1, reason: 'other', note: '  ab ' }).success).toBe(
      false,
    );
    expect(parse('adjustment', { qtyBaseDelta: 1, reason: 'other', note: 'abc' }).success).toBe(
      true,
    );
    expect(parse('adjustment', { qtyBaseDelta: -1, reason: 'found' }).success).toBe(true);
    expect(parse('adjustment', { qtyBaseDelta: 0, reason: 'found' }).success).toBe(false);
    expect(parse('adjustment', { qtyBaseDelta: 0.0000001, reason: 'found' }).success).toBe(false);
  });

  it('requires a spoilage reason from the defined list and a UUID batch id', () => {
    const ok = { ...unit, qty: 1, qtyBase: 1 };
    expect(parse('spoilage', ok).success).toBe(false);
    expect(parse('spoilage', { ...ok, reason: 'lost' }).success).toBe(false);
    expect(parse('spoilage', { ...ok, reason: 'theft', batchId: 'nope' }).success).toBe(false);
    expect(parse('spoilage', { ...ok, reason: 'theft', batchId: uuid(9) }).success).toBe(true);
  });

  it('keeps events from the existing PWA valid (no new required field)', () => {
    expect(parse('adjustment', { qtyBaseDelta: -2, reason: 'correction', note: 'x' }).success).toBe(
      true,
    );
    expect(parse('spoilage', { ...unit, qty: 1, qtyBase: 1, reason: 'spoiled' }).success).toBe(
      true,
    );
    expect(
      parse('stock_in', { ...unit, batchId: uuid(4), qty: 5, qtyBase: 5, totalCostMinor: 500 })
        .success,
    ).toBe(true);
    expect(
      parse('count', {
        countSessionId: 's',
        expectedBase: 3,
        countedBase: 2,
        ...unit,
        countedQty: 2,
      }).success,
    ).toBe(true);
  });
});

describe('expired stock needs approval (D-063)', () => {
  // the events are on 2030-01-01; the batch below expired the day before
  const EXPIRED = '2029-12-31';
  const approved = (...ids: string[]) => ({ approvedExpiredBatchIds: new Set(ids) });
  const batchesOf = (events: StockEvent[], options = {}) =>
    project(events, options).products.get(P)?.batches ?? [];

  it('skips an expired batch for a sale, taking fresh stock first and recording the rest as expired_stock', () => {
    const events = [
      stockIn(1, 0, 5, { expiryDate: EXPIRED }),
      stockIn(2, 1, 3, { expiryDate: '2031-01-01' }),
      sale(10, 10, 4),
    ];
    const s = project(events);
    expect((s.allocations.get(uuid(10)) ?? []).map((a) => `${a.batchId}:${a.qtyBase}`)).toEqual([
      'batch-2:3',
      'null:1',
    ]);
    expect(s.issues.filter((i) => i.eventId === uuid(10)).map((i) => i.kind)).toEqual([
      'expired_stock',
    ]);
    expect(batchesOf(events).find((b) => b.id === 'batch-1')?.qtyRemainingBase).toBe(5);
  });

  it('allocates the expired batch once it is approved, marking the allocation, with no flag', () => {
    const events = [stockIn(1, 0, 5, { expiryDate: EXPIRED }), sale(10, 10, 2)];
    const s = project(events, approved('batch-1'));
    const a = s.allocations.get(uuid(10)) ?? [];
    expect(a.map((x) => x.batchId)).toEqual(['batch-1']);
    expect(a[0]?.viaExpiredApproval).toBe(true);
    expect(s.issues.some((i) => i.eventId === uuid(10))).toBe(false);
  });

  it('does not change the expiry date and leaves non-expired and undated batches alone', () => {
    const events = [stockIn(1, 0, 5, { expiryDate: EXPIRED }), stockIn(2, 1, 5), sale(10, 10, 2)];
    const b = batchesOf(events, approved('batch-1'));
    expect(b.find((x) => x.id === 'batch-1')?.expiryDate).toBe(EXPIRED);
    const plain = project(events).allocations.get(uuid(10)) ?? [];
    expect(plain.map((x) => x.batchId)).toEqual(['batch-2']); // undated is not expired
    expect(project(events).issues.some((i) => i.eventId === uuid(10))).toBe(false);
  });

  it('judges expiry at the event time in the business timezone, not at reading time', () => {
    // 23:30 UTC on 2029-12-31 is already 2030-01-01 in Lagos (UTC+1), so the batch is expired there
    const lateSale = { ...sale(10, 0, 1), occurredAt: '2029-12-31T23:30:00.000Z' };
    const events = [
      { ...stockIn(1, 0, 5, { expiryDate: '2029-12-31' }), occurredAt: '2029-12-30T00:00:00.000Z' },
      lateSale,
    ];
    expect(project(events, { timeZone: 'UTC' }).issues.some((i) => i.eventId === uuid(10))).toBe(
      false,
    );
    expect(
      project(events, { timeZone: 'Africa/Lagos' }).issues.some((i) => i.eventId === uuid(10)),
    ).toBe(true);
  });

  it('is the same for every arrival order of the same events, with and without approval', () => {
    const events = [
      stockIn(1, 0, 5, { expiryDate: EXPIRED }),
      stockIn(2, 1, 2, { expiryDate: '2031-01-01' }),
      sale(10, 10, 3),
      sale(11, 11, 2),
    ];
    for (const opts of [{}, approved('batch-1')]) {
      const seen = new Set(
        permutations(events).map((order) =>
          JSON.stringify(
            [...project(order, opts).allocations].sort(([a], [b]) => (a < b ? -1 : 1)),
          ),
        ),
      );
      expect(seen.size).toBe(1);
    }
  });

  it('applies only to sales: spoilage can still write expired stock off', () => {
    const events = [stockIn(1, 0, 5, { expiryDate: EXPIRED }), spoil(10, 10, 5, 'batch-1')];
    const s = project(events);
    expect(onHand(s.products.get(P))).toBe(0);
    expect(s.issues.some((i) => i.eventId === uuid(10))).toBe(false);
  });
});

describe('backdated sales and expired stock (D-064)', () => {
  const E = '2030-01-01'; // the batch is good through 2030-01-01 and expired from 2030-01-02
  const batch = stockIn(1, 0, 5, { expiryDate: E });
  const saleAt = (occurredAt: string, receivedAt?: string, n = 10): StockEvent => ({
    ...sale(n, 0, 2),
    occurredAt,
    ...(receivedAt === undefined ? {} : { receivedAt }),
  });
  const issuesOf = (e: StockEvent) =>
    project([{ ...batch, occurredAt: '2029-12-01T00:00:00.000Z' }, e]).issues.filter(
      (i) => i.eventId === e.id,
    );
  const allocOf = (e: StockEvent) =>
    (
      project([{ ...batch, occurredAt: '2029-12-01T00:00:00.000Z' }, e]).allocations.get(e.id) ?? []
    ).map((a) => a.batchId);

  it('judges a sale received within 24 h at its own time, even when it arrives after the expiry', () => {
    // sold on the last good day, received 22 h later (already expired): a genuine prompt sync
    const e = saleAt('2030-01-01T10:00:00.000Z', '2030-01-02T08:00:00.000Z');
    expect(allocOf(e)).toEqual(['batch-1']);
    expect(issuesOf(e)).toEqual([]);
  });

  it('treats exactly 24 h as not backdated and anything more as backdated', () => {
    const exact = saleAt('2030-01-01T12:00:00.000Z', '2030-01-02T12:00:00.000Z');
    expect(expiryJudgedAt(exact)).toBe(exact.occurredAt);
    expect(allocOf(exact)).toEqual(['batch-1']);
    const over = saleAt('2030-01-01T12:00:00.000Z', '2030-01-02T12:00:00.001Z');
    expect(expiryJudgedAt(over)).toBe(over.receivedAt);
    expect(allocOf(over)).toEqual([null]);
  });

  it('does not let a backdated sale consume a batch that was expired when it was received', () => {
    // dated before the expiry, received three days after it
    const e = saleAt('2029-12-30T10:00:00.000Z', '2030-01-04T10:00:00.000Z');
    expect(allocOf(e)).toEqual([null]);
    const i = issuesOf(e);
    expect(i.map((x) => x.kind)).toEqual(['expired_stock']);
    expect(i[0]?.backdated).toBe(true);
  });

  it('lets an approved batch be used by that backdated sale, without changing any date', () => {
    const e = saleAt('2029-12-30T10:00:00.000Z', '2030-01-04T10:00:00.000Z');
    const s = project([{ ...batch, occurredAt: '2029-12-01T00:00:00.000Z' }, e], {
      approvedExpiredBatchIds: new Set(['batch-1']),
    });
    const a = s.allocations.get(e.id) ?? [];
    expect(a.map((x) => x.batchId)).toEqual(['batch-1']);
    expect(a[0]?.viaExpiredApproval).toBe(true);
    expect(s.products.get(P)?.batches[0]?.expiryDate).toBe(E);
    expect(e.occurredAt).toBe('2029-12-30T10:00:00.000Z');
  });

  it('allocates a backdated sale normally when the batch was still good when it was received', () => {
    const e = saleAt('2029-12-20T10:00:00.000Z', '2029-12-28T10:00:00.000Z');
    expect(allocOf(e)).toEqual(['batch-1']);
    expect(issuesOf(e)).toEqual([]);
  });

  it('judges a sale after the expiry as expired whatever the receipt time', () => {
    const e = saleAt('2030-01-05T10:00:00.000Z', '2030-01-05T11:00:00.000Z');
    expect(allocOf(e)).toEqual([null]);
    expect(issuesOf(e)[0]?.backdated).toBeUndefined();
  });

  it('uses the device time when no receipt time is known, and a future-dated sale at its own time', () => {
    expect(expiryJudgedAt({ occurredAt: '2030-01-01T00:00:00.000Z' })).toBe(
      '2030-01-01T00:00:00.000Z',
    );
    // received before it "happened": not backdated, judged at the (future) device time
    const future = saleAt('2030-01-05T10:00:00.000Z', '2030-01-01T10:00:00.000Z');
    expect(expiryJudgedAt(future)).toBe(future.occurredAt);
    expect(allocOf(future)).toEqual([null]);
  });

  it('reports a plain shortfall, not expired stock, when nothing at all could cover the sale', () => {
    const e = saleAt('2029-12-30T10:00:00.000Z', '2030-01-04T10:00:00.000Z');
    const s = project([e]);
    expect(s.issues.map((i) => i.kind)).toEqual(['negative_stock']);
  });

  it('is the same for every arrival order of the same events', () => {
    const events = [
      { ...batch, occurredAt: '2029-12-01T00:00:00.000Z' },
      saleAt('2029-12-30T10:00:00.000Z', '2030-01-04T10:00:00.000Z', 10),
      saleAt('2030-01-01T10:00:00.000Z', '2030-01-01T11:00:00.000Z', 11),
    ];
    const seen = new Set(
      permutations(events).map((order) =>
        JSON.stringify([...project(order).allocations].sort(([a], [b]) => (a < b ? -1 : 1))),
      ),
    );
    expect(seen.size).toBe(1);
  });
});
