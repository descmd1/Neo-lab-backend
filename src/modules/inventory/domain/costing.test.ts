import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { StockEvent } from './contract.js';
import {
  basisPoints,
  deliveryTotalMinor,
  divHalfUp,
  drawCost,
  formatPercent,
  newBatchCost,
  remainingCost,
  toMicro,
  undrawCost,
} from './money.js';
import { allocationCost, project, stockLevels, unvaluedBase } from './projection.js';

/** Hand-calculated checks of the exact costing (D-005, approved 2026-12-12). */

describe('money arithmetic', () => {
  it('rounds half-up, exactly, at the half', () => {
    expect(divHalfUp(1n, 2n)).toBe(1n); // 0.5 -> 1
    expect(divHalfUp(3n, 2n)).toBe(2n); // 1.5 -> 2
    expect(divHalfUp(1n, 3n)).toBe(0n); // 0.33 -> 0
    expect(divHalfUp(2n, 3n)).toBe(1n); // 0.67 -> 1
    expect(divHalfUp(5n, 10n)).toBe(1n);
    expect(divHalfUp(4n, 10n)).toBe(0n);
    expect(divHalfUp(0n, 7n)).toBe(0n);
  });
  it('converts six-decimal quantities to micro-units without error', () => {
    expect(toMicro(12.5)).toBe(12_500_000n);
    expect(toMicro(0.000001)).toBe(1n);
    expect(toMicro(0.333333)).toBe(333_333n);
    expect(toMicro(123456789.123456)).toBe(123_456_789_123_456n);
  });
  it('totals a delivery from the total, else per-unit price times quantity once, else unknown', () => {
    expect(deliveryTotalMinor({ qty: 3, totalCostMinor: 1000 })).toBe(1000n);
    expect(deliveryTotalMinor({ qty: 0.5, costPerUnitMinor: 333 })).toBe(167n); // 166.5 -> 167
    expect(deliveryTotalMinor({ qty: 2.5, costPerUnitMinor: 100 })).toBe(250n);
    expect(deliveryTotalMinor({ qty: 3, totalCostMinor: 0 })).toBe(0n); // free is known, not unknown
    expect(deliveryTotalMinor({ qty: 3 })).toBeNull();
  });
  it('computes percentages in basis points, half-up, with no float', () => {
    expect(basisPoints(1n, 3n)).toBe(3333n);
    expect(basisPoints(2n, 3n)).toBe(6667n);
    expect(basisPoints(5n, 0n)).toBeNull();
    expect(basisPoints(-1n, 3n)).toBe(-3333n);
    expect(formatPercent(3333n)).toBe('33.3');
    expect(formatPercent(6667n)).toBe('66.7');
    expect(formatPercent(10_000n)).toBe('100.0');
    expect(formatPercent(-250n)).toBe('-2.5');
    expect(formatPercent(0n)).toBe('0.0');
  });
});

describe('cumulative rounding of one batch', () => {
  const draw = (c: ReturnType<typeof newBatchCost>, qty: number) => drawCost(c, toMicro(qty));

  it('3 kg costing 1000, sold 1 kg at a time: 333, 334, 333 (cumulative 333, 667, 1000)', () => {
    const c = newBatchCost(1000n, toMicro(3));
    expect([draw(c, 1), draw(c, 1), draw(c, 1)]).toEqual([333n, 334n, 333n]);
    expect(remainingCost(c)).toBe(0n);
  });
  it('2 kg costing 1001: 501 then 500 (half rounds up on the first)', () => {
    const c = newBatchCost(1001n, toMicro(2));
    expect([draw(c, 1), draw(c, 1)]).toEqual([501n, 500n]);
  });
  it('the draws always add up to the total, whatever the sizes (six-decimal quantities)', () => {
    const c = newBatchCost(99_999n, toMicro(7.000001));
    const sizes = [0.333333, 1.5, 0.000001, 2.222222, 0.944444, 2];
    let sum = 0n;
    for (const q of sizes) sum += draw(c, q) ?? 0n;
    expect(sum + (remainingCost(c) ?? 0n)).toBe(99_999n);
    sum += draw(c, 7.000001 - sizes.reduce((t, x) => t + x, 0)) ?? 0n;
    expect(sum).toBe(99_999n);
    expect(remainingCost(c)).toBe(0n);
  });
  it('a batch with no cost draws null and has no value', () => {
    const c = newBatchCost(null, toMicro(5));
    expect(draw(c, 2)).toBeNull();
    expect(remainingCost(c)).toBeNull();
  });
  it('putting a draw back restores exactly its cost', () => {
    const c = newBatchCost(1000n, toMicro(3));
    const d1 = draw(c, 1);
    const d2 = draw(c, 1);
    undrawCost(c, toMicro(1), d1);
    expect(c.usedCostMinor).toBe(d2);
    // after an out-of-order undo the draws still add up, never negative, never above the total
    let sum = d2 ?? 0n;
    for (const q of [1, 1]) {
      const d = draw(c, q);
      expect(d !== null && d >= 0n).toBe(true);
      sum += d ?? 0n;
    }
    expect(sum).toBe(1000n);
    expect(remainingCost(c)).toBe(0n);
  });
  it('property: random draws and undos keep used + remaining = total and never go negative', () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 300; round++) {
      const total = BigInt(rnd(100_000));
      const units = 1 + rnd(50);
      const c = newBatchCost(total, toMicro(units));
      const live: { micro: bigint; cost: bigint }[] = [];
      for (let step = 0; step < 40; step++) {
        const left = c.receivedMicro - c.usedMicro;
        if (rnd(4) === 0 && live.length > 0) {
          const [d] = live.splice(rnd(live.length), 1);
          if (d !== undefined) undrawCost(c, d.micro, d.cost);
        } else if (left > 0n) {
          const take = 1n + BigInt(rnd(Number(left > 5_000_000n ? 5_000_000n : left)));
          const cost = drawCost(c, take);
          expect(cost).not.toBeNull();
          expect((cost ?? -1n) >= 0n).toBe(true);
          live.push({ micro: take, cost: cost ?? 0n });
        }
        const sum = live.reduce((t, d) => t + d.cost, 0n);
        expect(sum).toBe(c.usedCostMinor);
        expect((remainingCost(c) ?? -1n) >= 0n).toBe(true);
        expect(c.usedCostMinor + (remainingCost(c) ?? 0n)).toBe(total);
      }
    }
  });
});

// --------------------------------------------------------------------------------------------
// FEFO batch costing through the projection
// --------------------------------------------------------------------------------------------
const P = 'p1';
const U = 'u1';
const base = { businessId: 'b', productId: P, deviceId: 'd', userId: 'u' };
const at = (h: number, m = 0): string =>
  `2030-01-01T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const stockIn = (
  id: string,
  when: string,
  qty: number,
  batchId: string,
  cost: { totalCostMinor?: number; costPerUnitMinor?: number },
  expiryDate?: string,
): StockEvent => ({
  ...base,
  id,
  type: 'stock_in',
  occurredAt: when,
  payload: {
    batchId,
    unitId: U,
    qty,
    qtyBase: qty,
    ...cost,
    ...(expiryDate === undefined ? {} : { expiryDate }),
  },
});
const sale = (id: string, when: string, qty: number): StockEvent => ({
  ...base,
  id,
  type: 'sale',
  occurredAt: when,
  payload: { unitId: U, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: Math.round(qty * 500) },
});
const voidOf = (id: string, when: string, saleEventId: string): StockEvent => ({
  ...base,
  id,
  type: 'sale_void',
  occurredAt: when,
  payload: { saleEventId },
});
const spoil = (id: string, when: string, qty: number): StockEvent => ({
  ...base,
  id,
  type: 'spoilage',
  occurredAt: when,
  payload: { unitId: U, qty, qtyBase: qty, reason: 'damaged' },
});
const adjust = (id: string, when: string, delta: number): StockEvent => ({
  ...base,
  id,
  type: 'adjustment',
  occurredAt: when,
  payload: { qtyBaseDelta: delta, reason: delta > 0 ? 'found' : 'correction' },
});

const cost = (s: ReturnType<typeof project>, id: string) => allocationCost(s.allocations.get(id));
const value = (s: ReturnType<typeof project>) =>
  stockLevels(s).find((l) => l.productId === P)?.valueMinor;

describe('FEFO batch costing', () => {
  it('a sale across two batches takes each batch at its own exact cost', () => {
    // batch A (expires first): 4 kg for 1000; batch B: 6 kg for 3001. Sell 5 kg:
    // 4 kg from A = 1000; 1 kg from B = round(3001 x 1/6) = 500 (500.17)
    const s = project([
      stockIn('i1', at(8), 4, 'A', { totalCostMinor: 1000 }, '2030-02-01'),
      stockIn('i2', at(9), 6, 'B', { totalCostMinor: 3001 }, '2030-03-01'),
      sale('s1', at(10), 5),
    ]);
    const a = s.allocations.get('s1') ?? [];
    expect(a.map((x) => [x.batchId, x.qtyBase, x.costMinor])).toEqual([
      ['A', 4, 1000n],
      ['B', 1, 500n],
    ]);
    expect(cost(s, 's1')).toMatchObject({ costMinor: 1500n, complete: true });
    // what is left of B: 3001 - 500 = 2501 for 5 kg
    expect(value(s)).toBe(2501);
  });
  it('FEFO order is unchanged: earliest expiry first even if delivered later', () => {
    const s = project([
      stockIn('i1', at(8), 5, 'late', { totalCostMinor: 5000 }, '2030-06-01'),
      stockIn('i2', at(9), 5, 'soon', { totalCostMinor: 100 }, '2030-02-01'),
      sale('s1', at(10), 2),
    ]);
    expect((s.allocations.get('s1') ?? []).map((a) => [a.batchId, a.costMinor])).toEqual([
      ['soon', 40n],
    ]);
  });
  it('stock value is the exact cost still held, and batch values add up to what was paid', () => {
    const s = project([
      stockIn('i1', at(8), 3, 'A', { totalCostMinor: 1000 }),
      sale('s1', at(9), 1),
      sale('s2', at(9, 5), 1),
    ]);
    expect(cost(s, 's1').costMinor + cost(s, 's2').costMinor).toBe(667n);
    expect(value(s)).toBe(333);
    // a sale of the rest takes the exact remainder, so nothing is left over
    const t = project([
      stockIn('i1', at(8), 3, 'A', { totalCostMinor: 1000 }),
      sale('s1', at(9), 1),
      sale('s2', at(9, 5), 1),
      sale('s3', at(9, 10), 1),
    ]);
    expect(cost(t, 's3').costMinor).toBe(333n);
    expect(value(t)).toBe(0);
  });
  it('a per-unit price is rounded once into the delivery total', () => {
    const s = project([stockIn('i1', at(8), 0.5, 'A', { costPerUnitMinor: 333 })]);
    expect(value(s)).toBe(167);
  });
  it('spoilage and negative adjustments are costed the same way', () => {
    const s = project([
      stockIn('i1', at(8), 4, 'A', { totalCostMinor: 1000 }),
      spoil('w1', at(9), 1),
      adjust('a1', at(10), -1),
    ]);
    expect(cost(s, 'w1').costMinor).toBe(250n);
    expect(cost(s, 'a1').costMinor).toBe(250n);
    expect(value(s)).toBe(500);
  });
  it('a batch with no recorded cost is never valued and never costed as 0', () => {
    const s = project([
      stockIn('i1', at(8), 4, 'A', {}),
      stockIn('i2', at(9), 4, 'B', { totalCostMinor: 400 }, '2031-01-01'),
      sale('s1', at(10), 6),
    ]);
    const c = cost(s, 's1');
    expect(c.complete).toBe(false);
    // FEFO: B expires, so its 4 kg go first (known, 400); the other 2 kg come from A (no cost)
    expect(c.unknownBase).toBe(2);
    expect(c.costMinor).toBe(400n);
    expect(value(s)).toBe(0);
    expect(unvaluedBase(s, P)).toBe(2); // 2 kg of A are left: held, but not valued
    const t = project([stockIn('i1', at(8), 4, 'A', {})]);
    expect(value(t)).toBe(0);
    expect(unvaluedBase(t, P)).toBe(4); // 4 kg held but unvalued: reported as a quantity
  });
  it('found stock has no cost and is reported unvalued', () => {
    const s = project([adjust('a1', at(8), 3)]);
    expect(value(s)).toBe(0);
    expect(unvaluedBase(s, P)).toBe(3);
    const t = project([adjust('a1', at(8), 3), sale('s1', at(9), 2)]);
    expect(allocationCost(t.allocations.get('s1')).complete).toBe(false);
  });
  it('a void puts back the exact quantity and cost, including a batch that was used up', () => {
    const events = [stockIn('i1', at(8), 3, 'A', { totalCostMinor: 1000 }), sale('s1', at(9), 3)];
    const used = project(events);
    expect(value(used)).toBe(0);
    expect(cost(used, 's1').costMinor).toBe(1000n);
    const back = project([...events, voidOf('v1', at(10), 's1')]);
    expect(value(back)).toBe(1000);
    // sell again after the void: the same exact cost
    const again = project([...events, voidOf('v1', at(10), 's1'), sale('s2', at(11), 3)]);
    expect(cost(again, 's2').costMinor).toBe(1000n);
    expect(value(again)).toBe(0);
  });
});

describe('a sale recorded before the delivery that covers it (decision 2)', () => {
  it('is costed from the covering batch and flagged', () => {
    const s = project([
      sale('s1', at(8), 2), // no stock yet: runs past recorded stock
      stockIn('i1', at(9), 4, 'A', { totalCostMinor: 1000 }),
    ]);
    const a = (s.allocations.get('s1') ?? [])[0];
    expect(a?.batchId).toBeNull();
    expect(a?.costMinor).toBe(500n);
    expect(a?.costedFromLaterDelivery).toBe(true);
    expect(cost(s, 's1')).toMatchObject({
      costMinor: 500n,
      complete: true,
      costedFromLaterDelivery: true,
    });
    // the batch is worth what is left: 1000 - 500
    expect(value(s)).toBe(500);
  });
  it('until a delivery covers it, its cost is unknown, not zero', () => {
    const s = project([sale('s1', at(8), 2)]);
    expect(cost(s, 's1')).toMatchObject({ complete: false, unknownBase: 2 });
  });
  it('is covered oldest first, and across two deliveries', () => {
    const s = project([
      sale('s1', at(8), 2),
      sale('s2', at(8, 5), 3),
      stockIn('i1', at(9), 3, 'A', { totalCostMinor: 300 }), // covers s1 (2 kg = 200) and 1 kg of s2 (100)
      stockIn('i2', at(10), 5, 'B', { totalCostMinor: 1000 }), // covers the other 2 kg of s2 (400)
    ]);
    expect(cost(s, 's1')).toMatchObject({ costMinor: 200n, complete: true });
    expect(cost(s, 's2')).toMatchObject({ costMinor: 500n, complete: true });
    expect(value(s)).toBe(600); // 3 kg left of B: 1000 - 400
  });
  it('stays unknown if the covering delivery has no cost', () => {
    const s = project([sale('s1', at(8), 2), stockIn('i1', at(9), 4, 'A', {})]);
    expect(cost(s, 's1').complete).toBe(false);
  });
  it('stays unknown if uncosted stock (an adjustment) covered it', () => {
    const s = project([sale('s1', at(8), 2), adjust('a1', at(9), 2)]);
    expect(cost(s, 's1').complete).toBe(false);
    const t = project([
      sale('s1', at(8), 2),
      adjust('a1', at(9), 2),
      stockIn('i1', at(10), 4, 'A', { totalCostMinor: 400 }),
    ]);
    expect(cost(t, 's1').complete).toBe(false);
    expect(value(t)).toBe(400); // the later delivery was not touched by the cancelled sale
  });
  it('voiding a covered sale returns the stock and its cost to the batch', () => {
    const s = project([
      sale('s1', at(8), 2),
      stockIn('i1', at(9), 4, 'A', { totalCostMinor: 1000 }),
      voidOf('v1', at(10), 's1'),
    ]);
    expect(value(s)).toBe(1000);
    expect(s.products.get(P)?.looseQtyBase).toBe(0);
  });
  it('voiding a sale that is still uncovered removes it from the queue', () => {
    const s = project([
      sale('s1', at(8), 2),
      voidOf('v1', at(9), 's1'),
      stockIn('i1', at(10), 4, 'A', { totalCostMinor: 400 }),
    ]);
    expect(value(s)).toBe(400);
    expect(s.products.get(P)?.oversold.filter((a) => a.pending === true)).toEqual([]);
  });
});

describe('the money code has no floating-point arithmetic', () => {
  const FORBIDDEN =
    /Math\.(round|floor|ceil|trunc|pow)|parseFloat|toFixed|\* 1e|\/ 1e|\.\d+ \*|\* \d+\.\d/;
  it.each([
    'src/modules/inventory/domain/money.ts',
    'src/modules/reports/domain/report-rules.ts',
    'src/modules/reports/domain/costing-report.ts',
  ])('%s', (file) => {
    const code = readFileSync(file, 'utf8')
      .split('\n')
      .filter(
        (l) =>
          !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*'),
      )
      .join('\n');
    expect(code).not.toMatch(FORBIDDEN);
  });
});
