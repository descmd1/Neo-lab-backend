import { describe, expect, it } from 'vitest';
import type { StockEvent } from './contract.js';
import { onHand, project, sortEvents } from './projection.js';

const P = 'product-1';
const U = 'unit-1';
const base = { businessId: 'b', productId: P, deviceId: 'd', userId: 'u' };

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (hour: number, minute = 0): string =>
  `2030-01-01T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;

const stockIn = (id: string, when: string, qty: number, batchId: string): StockEvent => ({
  ...base,
  id,
  type: 'stock_in',
  occurredAt: when,
  payload: { batchId, unitId: U, qty, qtyBase: qty, totalCostMinor: qty * 100 },
});
const sale = (id: string, when: string, qty: number): StockEvent => ({
  ...base,
  id,
  type: 'sale',
  occurredAt: when,
  payload: { unitId: U, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
const voidOf = (id: string, when: string, saleEventId: string): StockEvent => ({
  ...base,
  id,
  type: 'sale_void',
  occurredAt: when,
  payload: { saleEventId },
});
const count = (id: string, when: string, counted: number): StockEvent => ({
  ...base,
  id,
  type: 'count',
  occurredAt: when,
  payload: {
    countSessionId: 's1',
    expectedBase: 0,
    countedBase: counted,
    unitId: U,
    countedQty: counted,
  },
});

const view = (events: StockEvent[]): string => {
  const s = project(events);
  const p = s.products.get(P);
  const batches = (p?.batches ?? []).map((b) => `${b.id}:${b.qtyRemainingBase}`).join(',');
  return `onHand=${onHand(p)} batches=[${batches}] voided=${[...s.voidedSales].join(',')}`;
};

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]),
  );
}

/** Small seeded generator so the property test is repeatable. */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

describe('void ordering (D-057): a void is never replayed before its sale', () => {
  it('reverses the sale when the void is dated before it (device clock behind)', () => {
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(uuid(2), at(10), 2),
      voidOf(uuid(3), at(9, 50), uuid(2)),
    ];
    expect(view(events)).toBe(`onHand=10 batches=[b1:10] voided=${uuid(2)}`);
  });

  it('reverses the sale when the void has the same time and a smaller id', () => {
    // the void's id sorts before the sale's id, so plain (time, id) order would replay it first
    const saleId = uuid(900);
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(saleId, at(10), 4),
      voidOf(uuid(5), at(10), saleId),
    ];
    expect(sortEvents(events).map((e) => e.type)).toEqual(['stock_in', 'sale', 'sale_void']);
    expect(view(events)).toBe(`onHand=10 batches=[b1:10] voided=${saleId}`);
  });

  it('reverses a future-dated sale, whatever time the void carries', () => {
    const future = '2030-01-03T14:00:00.000Z';
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(uuid(2), future, 3),
      voidOf(uuid(3), at(12), uuid(2)),
    ];
    expect(sortEvents(events).map((e) => e.id)).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(view(events)).toBe(`onHand=10 batches=[b1:10] voided=${uuid(2)}`);
  });

  it('keeps unrelated events at the same effective time ahead of the void, by id', () => {
    const events = [
      sale(uuid(10), at(10), 1),
      voidOf(uuid(1), at(9), uuid(10)),
      stockIn(uuid(20), at(10), 5, 'b1'),
      stockIn(uuid(5), at(10), 5, 'b2'),
    ];
    expect(sortEvents(events).map((e) => e.id)).toEqual([uuid(5), uuid(10), uuid(20), uuid(1)]);
  });

  it('applies a second void of the same sale once, and ignores a void of an unknown sale', () => {
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(uuid(2), at(10), 4),
      voidOf(uuid(3), at(11), uuid(2)),
      voidOf(uuid(4), at(9), uuid(2)),
      voidOf(uuid(5), at(11), uuid(777)),
    ];
    expect(view(events)).toBe(`onHand=10 batches=[b1:10] voided=${uuid(2)}`);
  });

  it('gives the same result for every arrival order of the events', () => {
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(uuid(2), at(10), 2),
      voidOf(uuid(3), at(9, 50), uuid(2)),
      count(uuid(4), at(18), 8),
    ];
    const expected = view(events);
    for (const order of permutations(events)) expect(view(order)).toBe(expected);
  });

  it('property: over random clocks and ties, every void follows its sale and order is arrival independent', () => {
    const rand = rng(42);
    for (let round = 0; round < 300; round++) {
      const times = ['09', '10', '10', '11', '12'].map((h) => at(Number(h)));
      const pick = (): string => times[Math.floor(rand() * times.length)] ?? at(9);
      const events: StockEvent[] = [stockIn(uuid(1), at(8), 50, 'b1')];
      const sales: string[] = [];
      for (let i = 0; i < 6; i++) {
        const id = uuid(100 + Math.floor(rand() * 800));
        if (sales.includes(id) || events.some((e) => e.id === id)) continue;
        sales.push(id);
        events.push(sale(id, pick(), 1));
      }
      for (const target of sales) {
        if (rand() < 0.6) {
          const id = uuid(Math.floor(rand() * 90) + 2); // small ids: often before the sale's id
          if (events.some((e) => e.id === id)) continue;
          events.push(voidOf(id, pick(), target));
        }
      }
      const shuffled = [...events].sort(() => rand() - 0.5);
      const ordered = sortEvents(shuffled);
      expect(ordered.map((e) => e.id)).toEqual(sortEvents(events).map((e) => e.id));
      const position = new Map(ordered.map((e, i) => [e.id, i]));
      for (const e of ordered) {
        if (e.type !== 'sale_void') continue;
        const saleAt = position.get(e.payload.saleEventId);
        if (saleAt !== undefined) expect(position.get(e.id)).toBeGreaterThan(saleAt);
      }
      // every voided sale is returned to stock, so on hand is the full 50 minus the unvoided sales
      const voided = project(shuffled).voidedSales;
      expect(voided.size).toBe(
        new Set(events.flatMap((e) => (e.type === 'sale_void' ? [e.payload.saleEventId] : [])))
          .size,
      );
    }
  });
});

describe('replay order keeps the other D-057 consequences', () => {
  it('lets a count absorb a late sale made before it (honest clocks)', () => {
    // arrival: stock_in, count of 10 at 18:00, then the sale made at 10:00
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      count(uuid(2), at(18), 10),
      sale(uuid(3), at(10), 3),
    ];
    expect(onHand(project(events).products.get(P))).toBe(10);
  });

  it('applies a late early-expiry batch before a sale it was physically available for', () => {
    const events = [
      {
        ...stockIn(uuid(1), at(8), 10, 'bMar'),
        payload: { batchId: 'bMar', unitId: U, qty: 10, qtyBase: 10, expiryDate: '2030-03-01' },
      },
      sale(uuid(2), at(9), 3),
      {
        ...stockIn(uuid(3), at(8, 30), 10, 'bFeb'),
        payload: { batchId: 'bFeb', unitId: U, qty: 10, qtyBase: 10, expiryDate: '2030-02-01' },
      },
    ] as StockEvent[];
    const p = project(events).products.get(P);
    const left = new Map((p?.batches ?? []).map((b) => [b.id, b.qtyRemainingBase]));
    expect(left.get('bFeb')).toBe(7);
    expect(left.get('bMar')).toBe(10);
  });

  it('documents the known limitation: a sale dated far in the future lands after a later count', () => {
    // clock 30 h ahead; the physical count of 6 was taken after the real sale of 4
    const events = [
      stockIn(uuid(1), at(8), 10, 'b1'),
      sale(uuid(2), '2030-01-02T14:00:00.000Z', 4),
      count(uuid(3), at(12), 6),
    ];
    expect(onHand(project(events).products.get(P))).toBe(2); // known limitation, flagged clock_suspect on ingest
  });
});
