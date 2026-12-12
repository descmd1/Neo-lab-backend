import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeClock, startApi, type Api } from '../support/api.js';

/**
 * D-005 (approved 2026-12-12): exact costing through the real API and PostgreSQL. Every figure is
 * worked out by hand in the comments. Cost is integer minor units; each delivery batch is costed by
 * cumulative half-up rounding; sales recorded before the delivery that covers them are costed from
 * it; unknown cost is never valued; margin always comes with its coverage.
 */
const clock = new FakeClock(new Date('2030-03-20T12:00:00.000Z'));
let api: Api;
beforeAll(async () => {
  api = await startApi({ clock });
});
afterAll(async () => {
  await api.close();
});

const req = (method: 'GET' | 'POST', url: string, token: string, body?: unknown) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: { authorization: `Bearer ${token}` },
  });

interface Shop {
  owner: string;
  manager: string;
  attendant: string;
  businessId: string;
}
async function shop(overrides: Record<string, unknown> = {}): Promise<Shop> {
  const t = await api.register(overrides);
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    businessId: t.businessId,
  };
}
interface Prod {
  id: string;
  kg: string;
}
async function product(token: string, name: string): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name,
    category: '',
    reorderLevelBase: 0,
    isFavourite: false,
    units: [
      { id: kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
    ],
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, kg };
}
const stockIn = (
  p: Prod,
  qty: number,
  at: string,
  cost: { totalCostMinor?: number; costPerUnitMinor?: number },
) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at,
  payload: { batchId: randomUUID(), unitId: p.kg, qty, qtyBase: qty, ...cost },
});
const sale = (p: Prod, qty: number, totalMinor: number, at: string) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at,
  payload: { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: totalMinor / qty, totalMinor },
});
const count = (p: Prod, session: string, counted: number, at: string) => ({
  id: randomUUID(),
  type: 'count',
  productId: p.id,
  occurredAt: at,
  payload: {
    countSessionId: session,
    expectedBase: 0,
    countedBase: counted,
    unitId: p.kg,
    countedQty: counted,
  },
});
async function push(token: string, events: unknown[]): Promise<void> {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ rejected: unknown[] }>().rejected).toEqual([]);
}
const get = async <T>(url: string, token: string): Promise<T> => {
  const res = await req('GET', url, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
};

interface StockValue {
  currency: string;
  valueMinor: number;
  complete: boolean;
  unvaluedProductCount: number;
  shortProductCount: number;
  products: { name: string; valueMinor: number; unvaluedQtyBase: string; shortBase: string }[];
}
interface Margin {
  currency: string;
  salesMinor: number;
  salesCount: number;
  costedSalesMinor: number;
  costOfGoodsSoldMinor: number;
  grossMarginMinor: number;
  grossMarginBps: number | null;
  uncostedSalesMinor: number;
  uncostedSalesCount: number;
  coverageBps: number | null;
  complete: boolean;
  costedFromLaterDeliveryCount: number;
}

describe('cumulative rounding, valuation, coverage', () => {
  let s: Shop;
  beforeAll(async () => {
    s = await shop();
    const rice = await product(s.owner, 'Rice');
    const beans = await product(s.owner, 'Beans');
    const oil = await product(s.owner, 'Oil');
    await push(s.owner, [
      stockIn(rice, 3, '2030-01-01T08:00:00.000Z', { totalCostMinor: 1000 }),
      sale(rice, 1, 500, '2030-01-01T09:00:00.000Z'),
      sale(rice, 1, 500, '2030-01-01T09:05:00.000Z'),
      stockIn(beans, 5, '2030-01-01T08:00:00.000Z', {}), // delivered with no cost recorded
      sale(beans, 1, 400, '2030-01-01T10:00:00.000Z'),
      stockIn(oil, 0.5, '2030-01-01T08:00:00.000Z', { costPerUnitMinor: 333 }), // 0.5 x 333 = 166.5 -> 167
    ]);
  });

  it('values stock at the exact cost held; unknown cost is a quantity, not a value', async () => {
    const v = await get<StockValue>('/reports/stock-value', s.owner);
    // rice: 3 kg for 1000, two sold at 333 and 334 -> 1 kg left worth 1000 - 667 = 333
    // oil: 167; beans: 4 kg held with no cost -> value 0 and 4 kg unvalued
    const by = new Map(v.products.map((p) => [p.name, p]));
    expect(by.get('Rice')?.valueMinor).toBe(333);
    expect(by.get('Oil')?.valueMinor).toBe(167);
    expect(by.get('Beans')).toMatchObject({ valueMinor: 0, unvaluedQtyBase: '4' });
    expect(v.valueMinor).toBe(500);
    expect(v.complete).toBe(false);
    expect(v.unvaluedProductCount).toBe(1);
    expect(v.currency).toBe('NGN');
  });

  it('gross margin covers only costed sales and always states its coverage', async () => {
    const m = await get<Margin>('/reports/margin?from=2030-01-01&to=2030-01-01', s.owner);
    // costed: two rice sales, revenue 1000, cost 333 + 334 = 667, margin 333 = 33.30%
    // uncosted: the beans sale (400), whose cost is unknown and is NOT inside the margin
    expect(m).toMatchObject({
      salesMinor: 1400,
      salesCount: 3,
      costedSalesMinor: 1000,
      costOfGoodsSoldMinor: 667,
      grossMarginMinor: 333,
      grossMarginBps: 3330,
      uncostedSalesMinor: 400,
      uncostedSalesCount: 1,
      coverageBps: 7143, // 1000 / 1400 = 71.43%
      complete: false,
      costedFromLaterDeliveryCount: 0,
    });
  });

  it('an empty period has no margin and no coverage (not zero, not 100%)', async () => {
    const m = await get<Margin>('/reports/margin?from=2030-02-01&to=2030-02-02', s.owner);
    expect(m).toMatchObject({
      salesMinor: 0,
      grossMarginBps: null,
      coverageBps: null,
      complete: true,
    });
  });

  it('exports margin and stock value with the coverage lines', async () => {
    const res = await req(
      'GET',
      '/reports/export.csv?kind=margin&from=2030-01-01&to=2030-01-01',
      s.owner,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Gross margin on costed sales,3.33');
    expect(res.body).toContain('Margin % of costed sales,33.3');
    expect(res.body).toContain('Cost coverage % of sales value,71.4');
    expect(res.body).toContain('Margin covers all sales,no');
    const sv = await req('GET', '/reports/export.csv?kind=stock-value', s.owner);
    expect(sv.body).toContain('Rice,kg,1,3.33,0,0');
    expect(sv.body).toContain('Beans,kg,4,0.00,4,0');
    expect(sv.body).toContain('Total (known cost),,,5.00');
    expect(sv.body).toContain('Covers all stock,no');
  });

  it('never exposes any of it to an Attendant, on any route or export', async () => {
    for (const url of [
      '/reports/stock-value',
      '/reports/margin?from=2030-01-01&to=2030-01-01',
      '/reports/waste?from=2030-01-01&to=2030-01-01',
      '/reports/weekly?weekOf=2030-01-01',
      '/reports/summary?from=2030-01-01&to=2030-01-01',
      '/reports/export.csv?kind=margin&from=2030-01-01&to=2030-01-01',
      '/reports/export.csv?kind=stock-value',
      '/reports/export.csv?kind=waste&from=2030-01-01&to=2030-01-01',
      '/reports/export.csv?kind=summary&from=2030-01-01&to=2030-01-01',
    ]) {
      const res = await req('GET', url, s.attendant);
      expect(res.statusCode, url).toBe(403);
      expect(res.body, url).not.toMatch(/Minor|valuation|margin|coverage|Rice/i);
      expect((await req('GET', url, s.manager)).statusCode, url).toBe(200);
    }
  });

  it('the stock and movement reads keep exact cost for management only', async () => {
    const stock = await get<{ productId: string; valueMinor?: number }[]>('/stock', s.owner);
    expect(stock.map((l) => l.valueMinor).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      0, 167, 333,
    ]);
    const att = await get<{ valueMinor?: number }[]>('/stock', s.attendant);
    expect(att.every((l) => l.valueMinor === undefined)).toBe(true);
  });
});

describe('a sale recorded before the delivery that covers it', () => {
  it('is costed from that delivery, flagged, and kept out of nothing', async () => {
    const s = await shop();
    const millet = await product(s.owner, 'Millet');
    const sold = sale(millet, 2, 3000, '2030-01-02T08:00:00.000Z');
    await push(s.owner, [
      sold, // no stock recorded yet: runs past stock
      stockIn(millet, 4, '2030-01-02T09:00:00.000Z', { totalCostMinor: 1000 }),
    ]);
    // 2 kg of the 4 kg delivery cost 500; revenue 3000; margin 2500 = 83.33%
    const m = await get<Margin>('/reports/margin?from=2030-01-02&to=2030-01-02', s.owner);
    expect(m).toMatchObject({
      salesMinor: 3000,
      costedSalesMinor: 3000,
      costOfGoodsSoldMinor: 500,
      grossMarginMinor: 2500,
      grossMarginBps: 8333,
      coverageBps: 10000,
      complete: true,
      costedFromLaterDeliveryCount: 1,
    });
    // the batch is worth what is left: 1000 - 500
    expect((await get<StockValue>('/reports/stock-value', s.owner)).valueMinor).toBe(500);
    // the movement shows the exact cost and the flag to management, and neither to an Attendant
    const mv = await get<{ allocations?: Record<string, unknown>[] }[]>(
      `/stock/${millet.id}/movements`,
      s.owner,
    );
    const alloc = mv
      .flatMap((x) => x.allocations ?? [])
      .find((a) => a.costedFromLaterDelivery === true);
    expect(alloc).toMatchObject({ batchId: null, costMinor: 500, costedFromLaterDelivery: true });
    const att = await get<{ allocations?: Record<string, unknown>[] }[]>(
      `/stock/${millet.id}/movements`,
      s.attendant,
    );
    expect(JSON.stringify(att)).not.toMatch(/costMinor|costedFromLaterDelivery|costPerBase/);
  });

  it('stays unknown, and is reported as such, until a delivery covers it', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Yam');
    await push(s.owner, [sale(p, 2, 3000, '2030-01-02T08:00:00.000Z')]);
    const m = await get<Margin>('/reports/margin?from=2030-01-02&to=2030-01-02', s.owner);
    expect(m).toMatchObject({
      salesMinor: 3000,
      costedSalesMinor: 0,
      uncostedSalesMinor: 3000,
      grossMarginBps: null,
      coverageBps: 0,
      complete: false,
    });
    const v = await get<StockValue>('/reports/stock-value', s.owner);
    expect(v.shortProductCount).toBe(1);
    expect(v.complete).toBe(false);
  });
});

describe('stock-count variance value (losses only)', () => {
  it('values a count below expected, and gives a count above expected no value', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Garri');
    await push(s.owner, [
      stockIn(p, 10, '2030-01-01T08:00:00.000Z', { totalCostMinor: 1000 }),
      count(p, 'loss', 7, '2030-01-01T10:00:00.000Z'), // 3 kg missing: 3 x 100 = 300
      count(p, 'gain', 12, '2030-01-01T11:00:00.000Z'), // expected 7, found 12: no value
    ]);
    const loss = await get<
      { varianceBase: string; lossValueMinor?: number; lossUnvaluedBase?: string }[]
    >('/stock/counts/loss/variance', s.owner);
    expect(loss[0]).toMatchObject({
      varianceBase: '-3',
      lossValueMinor: 300,
      lossUnvaluedBase: '0',
    });
    const gain = await get<{ varianceBase: string; lossValueMinor?: number }[]>(
      '/stock/counts/gain/variance',
      s.owner,
    );
    expect(gain[0]?.varianceBase).toBe('5');
    expect(gain[0]).not.toHaveProperty('lossValueMinor');
    // the same loss appears in the waste report as a count loss, valued
    const w = await get<{
      valueMinor: number;
      groups: { source: string; reason: string; valueMinor: number }[];
    }>('/reports/waste?from=2030-01-01&to=2030-01-01', s.owner);
    expect(w.groups).toEqual([
      expect.objectContaining({ source: 'count', reason: 'count_variance', valueMinor: 300 }),
    ]);
    expect(w.valueMinor).toBe(300);
    // an Attendant cannot read the variance at all (Prompt 6)
    expect((await req('GET', '/stock/counts/loss/variance', s.attendant)).statusCode).toBe(403);
  });
});

describe('two businesses side by side', () => {
  it('each sees only its own costs, currency and totals', async () => {
    const ngn = await shop();
    const gbp = await shop({ currency: 'GBP', timezone: 'Europe/London' });
    const a = await product(ngn.owner, 'Egusi');
    const b = await product(gbp.owner, 'Egusi');
    await push(ngn.owner, [
      stockIn(a, 10, '2030-01-01T08:00:00.000Z', { totalCostMinor: 10_000 }),
      sale(a, 2, 5000, '2030-01-01T09:00:00.000Z'),
    ]);
    await push(gbp.owner, [
      stockIn(b, 4, '2030-01-01T08:00:00.000Z', { totalCostMinor: 1001 }),
      sale(b, 1, 700, '2030-01-01T09:00:00.000Z'),
    ]);
    const va = await get<StockValue>('/reports/stock-value', ngn.owner);
    const vb = await get<StockValue>('/reports/stock-value', gbp.owner);
    expect(va).toMatchObject({ currency: 'NGN', valueMinor: 8000 }); // 10 kg for 10000, 2 kg out at 2000
    expect(vb).toMatchObject({ currency: 'GBP', valueMinor: 751 }); // 1 kg out = round(1001/4) = 250
    const ma = await get<Margin>('/reports/margin?from=2030-01-01&to=2030-01-01', ngn.owner);
    const mb = await get<Margin>('/reports/margin?from=2030-01-01&to=2030-01-01', gbp.owner);
    expect(ma).toMatchObject({
      currency: 'NGN',
      costOfGoodsSoldMinor: 2000,
      grossMarginMinor: 3000,
    });
    expect(mb).toMatchObject({ currency: 'GBP', costOfGoodsSoldMinor: 250, grossMarginMinor: 450 });
    // a token of one business cannot reach the other's figures by any parameter
    const spoof = await get<StockValue>(
      `/reports/stock-value?businessId=${gbp.businessId}`,
      ngn.owner,
    );
    expect(spoof.valueMinor).toBe(8000);
    // and the other business's own cost never appears in the first one's exports
    const csv = await req('GET', '/reports/export.csv?kind=stock-value', ngn.owner);
    expect(csv.body).not.toContain('7.51');
  });
});

describe('historical events are not changed by costing', () => {
  it('reading every costing report writes no stock event and leaves the log untouched', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Plantain');
    await push(s.owner, [
      stockIn(p, 3, '2030-01-01T08:00:00.000Z', { totalCostMinor: 1000 }),
      sale(p, 1, 500, '2030-01-01T09:00:00.000Z'),
    ]);
    const c = await api.db.ownerClient();
    try {
      const snap = async () =>
        (
          await c.query<{ h: string }>(
            `SELECT md5(string_agg(e::text, '|' ORDER BY seq)) AS h FROM stock_event e WHERE business_id = $1`,
            [s.businessId],
          )
        ).rows[0]?.h;
      const before = await snap();
      for (const u of [
        '/reports/stock-value',
        '/reports/margin?from=2030-01-01&to=2030-01-01',
        '/reports/waste?from=2030-01-01&to=2030-01-01',
        '/reports/summary?from=2030-01-01&to=2030-01-01',
        '/reports/weekly?weekOf=2030-01-01',
      ])
        await get(u, s.owner);
      expect(await snap()).toBe(before);
    } finally {
      await c.end();
    }
  });
});
