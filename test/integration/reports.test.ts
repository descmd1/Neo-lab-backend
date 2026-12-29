import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeClock, startApi, type Api } from '../support/api.js';

/**
 * Prompt 8: reports and CSV exports against a hand-calculated fixture shop, real PostgreSQL.
 *
 * Every expected figure below is worked out by hand from the events listed in `fixture()`, not read
 * back from the code under test. The business is in Africa/Lagos (UTC+1, no daylight saving), so
 * the local day and the UTC day differ around midnight on purpose:
 *
 *   S0 sold 2029-12-30T23:30Z  = local 2029-12-31 00:30  (a UTC calendar would put it a day early)
 *   S4 sold 2030-01-06T23:30Z  = local 2030-01-07 00:30  (a UTC calendar would put it a day early)
 *
 * The clock is 2030-03-20 12:00Z (a Wednesday), so the last completed week is 2030-03-11..17.
 */
const clock = new FakeClock(new Date('2030-03-20T12:00:00.000Z'));
let api: Api;
beforeAll(async () => {
  api = await startApi({ clock });
});
afterAll(async () => {
  await api.close();
});

type Method = 'GET' | 'POST';
const req = (method: Method, url: string, token?: string, body?: unknown) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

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
async function product(token: string, name: string, reorderLevelBase = 0): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name,
    category: 'Grains',
    reorderLevelBase,
    isFavourite: false,
    units: [
      { id: kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
    ],
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, kg };
}
const stockIn = (p: Prod, qty: number, at: string) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at,
  payload: { batchId: randomUUID(), unitId: p.kg, qty, qtyBase: qty, totalCostMinor: qty * 1000 },
});
const sale = (p: Prod, qty: number, totalMinor: number, at: string) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at,
  payload: { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: totalMinor / qty, totalMinor },
});
const voidOf = (s: { id: string; productId: string }, at: string) => ({
  id: randomUUID(),
  type: 'sale_void',
  productId: s.productId,
  occurredAt: at,
  payload: { saleEventId: s.id },
});
const spoilage = (p: Prod, qty: number, reason: string, at: string) => ({
  id: randomUUID(),
  type: 'spoilage',
  productId: p.id,
  occurredAt: at,
  payload: { unitId: p.kg, qty, qtyBase: qty, reason },
});
const adjustment = (p: Prod, delta: number, reason: string, at: string) => ({
  id: randomUUID(),
  type: 'adjustment',
  productId: p.id,
  occurredAt: at,
  payload: { qtyBaseDelta: delta, reason },
});
async function pushEvents(token: string, events: unknown[]): Promise<void> {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ rejected: unknown[] }>().rejected).toEqual([]);
}

const EGUSI = 'Ọbẹ̀ ẹ̀gúsí, "extra"';
const INJECTED = '=HYPERLINK("http://evil.example","x")';

interface Fixture {
  s: Shop;
  rice: Prod;
  egusi: Prod;
  palm: Prod;
  injected: Prod;
}
async function fixture(): Promise<Fixture> {
  const s = await shop();
  const rice = await product(s.owner, 'Rice', 50);
  const egusi = await product(s.owner, EGUSI, 20);
  const palm = await product(s.owner, 'Palm oil', 0);
  const injected = await product(s.owner, INJECTED, 0);
  const s3 = sale(rice, 1, 500, '2030-01-03T09:00:00.000Z');
  await pushEvents(s.owner, [
    stockIn(rice, 100, '2029-12-30T10:00:00.000Z'),
    stockIn(egusi, 20, '2029-12-30T10:05:00.000Z'),
    stockIn(palm, 10, '2029-12-30T10:10:00.000Z'),
    stockIn(injected, 5, '2029-12-30T10:15:00.000Z'),
    sale(rice, 2, 1000, '2029-12-30T23:30:00.000Z'), // S0: local 12-31
    sale(rice, 10, 5000, '2030-01-02T10:00:00.000Z'), // S1
    sale(rice, 5, 2500, '2030-01-02T11:00:00.000Z'), // S2
    s3, // S3: voided below
    voidOf(s3, '2030-01-03T09:05:00.000Z'),
    sale(injected, 1, 300, '2030-01-03T10:00:00.000Z'), // S5
    sale(egusi, 4, 6000, '2030-01-04T10:00:00.000Z'), // E1
    spoilage(egusi, 1, 'damaged', '2030-01-05T10:00:00.000Z'),
    adjustment(egusi, -2, 'correction', '2030-01-05T11:00:00.000Z'),
    adjustment(egusi, 3, 'found', '2030-01-05T12:00:00.000Z'), // a gain, not waste
    sale(rice, 1, 500, '2030-01-06T23:30:00.000Z'), // S4: local 01-07
  ]);
  return { s, rice, egusi, palm, injected };
}

let fx: Fixture;
beforeAll(async () => {
  fx = await fixture();
});

const get = async <T>(url: string, token = fx.s.owner): Promise<T> => {
  const res = await req('GET', url, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
};

// --------------------------------------------------------------------------------------------
// sales
// --------------------------------------------------------------------------------------------
describe('sales report', () => {
  it('totals the recorded sales by LOCAL day, leaves voided sales out and counts them apart', async () => {
    // 12-31 S0 1000 | 01-02 S1+S2 7500 | 01-03 S5 300 (S3 voided) | 01-04 E1 6000 | 01-07 S4 500
    const r = await get<{
      salesMinor: number;
      salesCount: number;
      voidedSalesCount: number;
      voidedSalesMinor: number;
      currency: string;
      timezone: string;
      daily: { date: string; salesMinor: number; salesCount: number }[];
    }>('/reports/sales?from=2029-12-31&to=2030-01-07');
    expect(r.salesMinor).toBe(1000 + 7500 + 300 + 6000 + 500);
    expect(r.salesCount).toBe(6);
    expect(r.voidedSalesCount).toBe(1);
    expect(r.voidedSalesMinor).toBe(500);
    expect(r.currency).toBe('NGN');
    expect(r.timezone).toBe('Africa/Lagos');
    expect(r.daily.map((d) => d.date)).toEqual([
      '2029-12-31',
      '2030-01-01',
      '2030-01-02',
      '2030-01-03',
      '2030-01-04',
      '2030-01-05',
      '2030-01-06',
      '2030-01-07',
    ]);
    expect(r.daily.map((d) => d.salesMinor)).toEqual([1000, 0, 7500, 300, 6000, 0, 0, 500]);
    expect(r.daily.map((d) => d.salesCount)).toEqual([1, 0, 2, 1, 1, 0, 0, 1]);
    expect(r.daily.reduce((t, d) => t + d.salesMinor, 0)).toBe(r.salesMinor);
  });

  it('reconciles with the stored sale rows, computed independently in SQL', async () => {
    const rows = await ownerQuery<{ total: string; n: string }>(
      `SELECT sum((payload->>'totalMinor')::bigint)::text AS total, count(*)::text AS n
         FROM stock_event e
        WHERE business_id = $1 AND type = 'sale'
          AND NOT EXISTS (SELECT 1 FROM stock_event v WHERE v.reverses_event_id = e.id)`,
      [fx.s.businessId],
    );
    const r = await get<{ salesMinor: number; salesCount: number }>(
      '/reports/sales?from=2029-12-01&to=2030-02-01',
    );
    expect(String(r.salesMinor)).toBe(rows[0]?.total);
    expect(String(r.salesCount)).toBe(rows[0]?.n);
  });

  it('uses local week boundaries, not UTC ones', async () => {
    // Dec 31 .. Jan 6 local: S0 (local 12-31) is in, S4 (local 01-07) is out
    const r = await get<{ salesMinor: number; salesCount: number }>(
      '/reports/sales?from=2029-12-31&to=2030-01-06',
    );
    expect(r.salesMinor).toBe(1000 + 7500 + 300 + 6000);
    expect(r.salesCount).toBe(5);
  });

  it('answers an empty period with zeros and a row for every day', async () => {
    const r = await get<{ salesMinor: number; salesCount: number; daily: unknown[] }>(
      '/reports/sales?from=2030-02-01&to=2030-02-03',
    );
    expect(r.salesMinor).toBe(0);
    expect(r.salesCount).toBe(0);
    expect(r.daily).toHaveLength(3);
  });

  it('is the same for Owner and Manager', async () => {
    const a = await get<{ salesMinor: number }>('/reports/sales?from=2029-12-31&to=2030-01-07');
    const b = await get<{ salesMinor: number }>(
      '/reports/sales?from=2029-12-31&to=2030-01-07',
      fx.s.manager,
    );
    expect(b.salesMinor).toBe(a.salesMinor);
  });
});

describe('daylight saving and currencies', () => {
  it('resolves local days across a clock change (America/New_York, 2030-03-10)', async () => {
    const s = await shop({ currency: 'USD', timezone: 'America/New_York' });
    const p = await product(s.owner, 'Yam');
    await pushEvents(s.owner, [
      stockIn(p, 50, '2030-03-01T10:00:00.000Z'),
      sale(p, 1, 100, '2030-03-10T04:30:00.000Z'), // EST: local 03-09 23:30
      sale(p, 1, 200, '2030-03-11T03:30:00.000Z'), // EDT: local 03-10 23:30
      sale(p, 1, 400, '2030-03-11T04:30:00.000Z'), // EDT: local 03-11 00:30
    ]);
    const day10 = await get<{ salesMinor: number; currency: string }>(
      '/reports/sales?from=2030-03-10&to=2030-03-10',
      s.owner,
    );
    expect(day10.salesMinor).toBe(200);
    expect(day10.currency).toBe('USD');
    const day9 = await get<{ salesMinor: number }>(
      '/reports/sales?from=2030-03-09&to=2030-03-09',
      s.owner,
    );
    expect(day9.salesMinor).toBe(100);
    const day11 = await get<{ salesMinor: number }>(
      '/reports/sales?from=2030-03-11&to=2030-03-11',
      s.owner,
    );
    expect(day11.salesMinor).toBe(400);
  });

  it('keeps each business in its own currency and totals', async () => {
    const a = await get<{ currency: string; salesMinor: number }>(
      '/reports/sales?from=2030-01-01&to=2030-01-31',
    );
    const g = await shop({ currency: 'GBP', timezone: 'Europe/London' });
    const p = await product(g.owner, 'Plantain');
    await pushEvents(g.owner, [
      stockIn(p, 5, '2030-01-01T08:00:00.000Z'),
      sale(p, 1, 777, '2030-01-03T09:00:00.000Z'),
    ]);
    const b = await get<{ currency: string; salesMinor: number }>(
      '/reports/sales?from=2030-01-01&to=2030-01-31',
      g.owner,
    );
    expect(b.currency).toBe('GBP');
    expect(b.salesMinor).toBe(777);
    expect(a.currency).toBe('NGN');
    const again = await get<{ salesMinor: number }>('/reports/sales?from=2030-01-01&to=2030-01-31');
    expect(again.salesMinor).toBe(a.salesMinor);
  });
});

// --------------------------------------------------------------------------------------------
// movers, waste, weekly
// --------------------------------------------------------------------------------------------
describe('top and slow movers', () => {
  it('ranks by sales value over the week; slow movers are stocked products, unsold first', async () => {
    const r = await get<{
      rankedBy: string;
      topSellers: { rank: number; name: string; qtyBase: string; salesMinor: number }[];
      slowMovers: {
        rank: number;
        name: string;
        qtyBase: string;
        salesMinor: number;
        onHandBase: string;
      }[];
    }>('/reports/movers?from=2029-12-31&to=2030-01-06');
    expect(r.rankedBy).toBe('sales_value');
    // Rice 1000+5000+2500 = 8500 (17 kg); Egusi 6000 (4 kg); Injected 300 (1 kg); S3 voided; S4 outside
    expect(r.topSellers.map((x) => [x.rank, x.name, x.qtyBase, x.salesMinor])).toEqual([
      [1, 'Rice', '17', 8500],
      [2, EGUSI, '4', 6000],
      [3, INJECTED, '1', 300],
    ]);
    // on hand now: Palm 10 (no sales), Injected 4, Egusi 16, Rice 82 (100-2-10-5-1; the voided kg is back)
    expect(r.slowMovers.map((x) => [x.rank, x.name, x.salesMinor, x.onHandBase])).toEqual([
      [1, 'Palm oil', 0, '10'],
      [2, INJECTED, 300, '4'],
      [3, EGUSI, 6000, '16'],
      [4, 'Rice', 8500, '82'],
    ]);
  });
  it('honours the limit and rejects a bad one', async () => {
    const r = await get<{ topSellers: unknown[]; slowMovers: unknown[] }>(
      '/reports/movers?from=2029-12-31&to=2030-01-06&limit=1',
    );
    expect(r.topSellers).toHaveLength(1);
    expect(r.slowMovers).toHaveLength(1);
    for (const bad of ['0', '51', 'x', '1.5']) {
      const res = await req(
        'GET',
        `/reports/movers?from=2029-12-31&to=2030-01-06&limit=${bad}`,
        fx.s.owner,
      );
      expect(res.statusCode, bad).toBe(400);
    }
  });
  it('has no top sellers in an empty period, but still lists stocked products as slow', async () => {
    const r = await get<{ topSellers: unknown[]; slowMovers: { salesMinor: number }[] }>(
      '/reports/movers?from=2030-02-01&to=2030-02-07',
    );
    expect(r.topSellers).toEqual([]);
    expect(r.slowMovers).toHaveLength(4);
    expect(r.slowMovers.every((x) => x.salesMinor === 0)).toBe(true);
  });
});

describe('waste by reason', () => {
  it('groups recorded losses by reason, with quantities and no value', async () => {
    const r = await get<{
      groups: {
        source: string;
        reason: string;
        eventCount: number;
        products: { name: string; qtyBase: string }[];
      }[];
      valueMinor: number;
      complete: boolean;
      currency: string;
      withheld: unknown[];
    }>('/reports/waste?from=2029-12-31&to=2030-01-06');
    expect(r.groups).toEqual([
      {
        source: 'adjustment',
        reason: 'correction',
        eventCount: 1,
        valueMinor: 2000,
        complete: true,
        products: [
          expect.objectContaining({
            name: EGUSI,
            qtyBase: '2',
            valueMinor: 2000,
            unvaluedQtyBase: '0',
          }),
        ],
      },
      {
        source: 'spoilage',
        reason: 'damaged',
        eventCount: 1,
        valueMinor: 1000,
        complete: true,
        products: [
          expect.objectContaining({
            name: EGUSI,
            qtyBase: '1',
            valueMinor: 1000,
            unvaluedQtyBase: '0',
          }),
        ],
      },
    ]);
    // egusi cost 1000 a kg (20 kg for 20000): 2 kg adjusted away + 1 kg spoiled
    expect(r.valueMinor).toBe(3000);
    expect(r.complete).toBe(true);
    expect(r.currency).toBe('NGN');
    // the +3 'found' adjustment is a gain, not waste
    expect(JSON.stringify(r.groups)).not.toContain('found');
    expect(r.withheld).toEqual([]);
  });
  it('is empty when nothing was lost', async () => {
    const r = await get<{ groups: unknown[] }>('/reports/waste?from=2030-02-01&to=2030-02-07');
    expect(r.groups).toEqual([]);
  });
});

describe('weekly summary', () => {
  it('summarises Monday to Sunday of the week containing weekOf', async () => {
    const r = await get<{
      week: { from: string; to: string };
      sales: { salesMinor: number; salesCount: number; voidedSalesCount: number };
      topSellers: { name: string }[];
      waste: { reason: string }[];
      reorder: { name: string; onHandBase: string; reorderLevelBase: string }[];
      withheld: unknown[];
      wasteValueMinor: number;
      margin: {
        salesMinor: number;
        costedSalesMinor: number;
        costOfGoodsSoldMinor: number;
        grossMarginMinor: number;
        grossMarginBps: number;
        coverageBps: number;
        complete: boolean;
      };
    }>('/reports/weekly?weekOf=2030-01-03'); // a Thursday
    expect(r.week).toEqual({ from: '2029-12-31', to: '2030-01-06' });
    expect(r.sales.salesMinor).toBe(1000 + 7500 + 300 + 6000);
    expect(r.sales.salesCount).toBe(5);
    expect(r.sales.voidedSalesCount).toBe(1);
    expect(r.topSellers.map((t) => t.name)).toEqual(['Rice', EGUSI, INJECTED]);
    expect(r.waste.map((w) => w.reason)).toEqual(['correction', 'damaged']);
    // Egusi 16 kg is below its 20 kg level; Rice 82 is above 50
    expect(r.reorder).toEqual([
      expect.objectContaining({ name: EGUSI, onHandBase: '16', reorderLevelBase: '20' }),
    ]);
    // cost 1000 a kg everywhere: COGS = 2+10+5 kg rice, 1 kg injected, 4 kg egusi = 22 kg = 22000
    // margin = 14800 - 22000 = -7200 (a loss: the fixture sells below cost); -7200/14800 = -48.65%
    expect(r.margin).toMatchObject({
      salesMinor: 14800,
      costedSalesMinor: 14800,
      costOfGoodsSoldMinor: 22000,
      grossMarginMinor: -7200,
      grossMarginBps: -4865,
      coverageBps: 10000,
      complete: true,
    });
    expect(r.wasteValueMinor).toBe(3000);
    expect(r.withheld).toEqual([]);
  });
  it('defaults to the last completed week in the business time zone', async () => {
    // the clock is Wednesday 2030-03-20 12:00Z = 13:00 in Lagos
    const r = await get<{ week: { from: string; to: string }; sales: { salesMinor: number } }>(
      '/reports/weekly',
    );
    expect(r.week).toEqual({ from: '2030-03-11', to: '2030-03-17' });
    expect(r.sales.salesMinor).toBe(0);
  });
  it('puts a Sunday and a Monday in different weeks', async () => {
    const sun = await get<{ week: { from: string } }>('/reports/weekly?weekOf=2030-01-06');
    const mon = await get<{ week: { from: string } }>('/reports/weekly?weekOf=2030-01-07');
    expect(sun.week.from).toBe('2029-12-31');
    expect(mon.week.from).toBe('2030-01-07');
  });
});

describe('legacy summary', () => {
  it('keeps its route and shape, adds exact margin with coverage, and the flat figures the PWA reads', async () => {
    const r = await get<Record<string, unknown>>('/reports/summary?from=2029-12-31&to=2030-01-06');
    expect(r.salesMinor).toBe(14800);
    expect(r).not.toHaveProperty('costOfSalesMinor');
    // D-077, worked by hand: margin 14800 - 22000; waste 1 kg damaged + 2 kg correction at 1000 a kg
    expect(r.grossProfitMinor).toBe(-7200);
    expect(r.marginPct).toBe(-48.65);
    expect(r.wasteValueMinor).toBe(3000);
    expect(r.stockValueMinor).toBe(109000);
    expect(r.margin).toMatchObject({ grossMarginMinor: -7200, coverageBps: 10000, complete: true });
    expect(r.stockValue).toEqual({ valueMinor: 109000, complete: false });
    expect(r.withheld).toEqual([]);
  });
});

describe('summary flat figures (D-077)', () => {
  const url = '/reports/summary?from=2029-12-31&to=2030-01-06';
  const FLAT = ['grossProfitMinor', 'marginPct', 'wasteValueMinor', 'stockValueMinor'];

  it('gives the Manager what the Owner gets, and refuses the Attendant with no figure at all', async () => {
    const owner = await get<Record<string, unknown>>(url, fx.s.owner);
    const manager = await get<Record<string, unknown>>(url, fx.s.manager);
    for (const k of FLAT) {
      expect(typeof owner[k], k).toBe('number');
      expect(manager[k], k).toBe(owner[k]);
    }
    const denied = await req('GET', url, fx.s.attendant);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toMatch(/Minor|marginPct|grossProfit/);
  });

  it('reports a real zero when nothing was sold, and no percentage', async () => {
    const r = await get<Record<string, unknown>>('/reports/summary?from=2030-02-01&to=2030-02-07');
    expect(r.grossProfitMinor).toBe(0);
    expect(r.wasteValueMinor).toBe(0);
    expect(r).not.toHaveProperty('marginPct');
  });

  it('gives no profit figure, rather than zero, when no sale has a known cost', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Uncosted', 0);
    await pushEvents(s.owner, [sale(p, 1, 500, '2030-01-02T10:00:00.000Z')]);
    const r = await get<Record<string, unknown>>(url, s.owner);
    expect(r.salesMinor).toBe(500);
    expect(r).not.toHaveProperty('grossProfitMinor');
    expect(r).not.toHaveProperty('marginPct');
  });
});

// --------------------------------------------------------------------------------------------
// input validation and read-only behaviour
// --------------------------------------------------------------------------------------------
describe('validation', () => {
  const bad = [
    '/reports/sales',
    '/reports/sales?from=2030-01-01',
    '/reports/sales?from=2030-01-05&to=2030-01-01',
    '/reports/sales?from=2030-13-01&to=2030-13-02',
    '/reports/sales?from=yesterday&to=today',
    '/reports/sales?from=2030-02-30&to=2030-03-01',
    '/reports/sales?from=2029-01-01&to=2030-01-02', // 367 days; 366 is the limit
    '/reports/weekly?weekOf=nope',
    '/reports/export.csv?kind=nope',
    '/reports/export.csv?kind=sales',
  ];
  it.each(bad)('refuses %s with 400', async (url) => {
    const res = await req('GET', url, fx.s.owner);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('validation_failed');
  });
  it('accepts exactly 366 days', async () => {
    const res = await req('GET', '/reports/sales?from=2029-01-02&to=2030-01-02', fx.s.owner);
    expect(res.statusCode, res.body).toBe(200);
  });
  it('ignores unknown query parameters (they can never switch cost figures on)', async () => {
    const plain = await get<Record<string, unknown>>(
      '/reports/sales?from=2029-12-31&to=2030-01-07',
    );
    const extra = await get<Record<string, unknown>>(
      '/reports/sales?from=2029-12-31&to=2030-01-07&includeCost=true&cost=1&margin=true&valuation=1&view=full&role=owner',
    );
    expect({ ...extra, generatedAt: 0 }).toEqual({ ...plain, generatedAt: 0 });
  });
});

describe('reports are read-only', () => {
  it('write no stock event and change no stock', async () => {
    const count = async () =>
      (
        await ownerQuery<{ n: string }>(
          `SELECT count(*)::text AS n FROM stock_event WHERE business_id=$1`,
          [fx.s.businessId],
        )
      )[0]?.n;
    const before = await count();
    const stock = await get<unknown>('/stock');
    for (const u of [
      '/reports/summary?from=2029-12-31&to=2030-01-06',
      '/reports/sales?from=2029-12-31&to=2030-01-06',
      '/reports/movers?from=2029-12-31&to=2030-01-06',
      '/reports/waste?from=2029-12-31&to=2030-01-06',
      '/reports/weekly',
    ])
      await get(u);
    expect(await count()).toBe(before);
    expect(await get<unknown>('/stock')).toEqual(stock);
  });
});

// --------------------------------------------------------------------------------------------
// authorisation, tenant isolation, leakage
// --------------------------------------------------------------------------------------------
const JSON_ROUTES = [
  '/reports/summary?from=2029-12-31&to=2030-01-06',
  '/reports/sales?from=2029-12-31&to=2030-01-06',
  '/reports/movers?from=2029-12-31&to=2030-01-06',
  '/reports/waste?from=2029-12-31&to=2030-01-06',
  '/reports/margin?from=2029-12-31&to=2030-01-06',
  '/reports/stock-value',
  '/reports/weekly?weekOf=2030-01-03',
];
const CSV_ROUTES = [
  'summary',
  'stock',
  'stock-value',
  'sales',
  'movers',
  'waste',
  'margin',
  'weekly',
].map((k) => `/reports/export.csv?kind=${k}&from=2029-12-31&to=2030-01-06&weekOf=2030-01-03`);

describe('authorisation', () => {
  it.each([...JSON_ROUTES, ...CSV_ROUTES])('%s: no token is 401', async (url) => {
    expect((await req('GET', url)).statusCode).toBe(401);
  });
  it.each([...JSON_ROUTES, ...CSV_ROUTES])(
    '%s: an Attendant is 403 with no figures',
    async (url) => {
      const res = await req('GET', url, fx.s.attendant);
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toMatch(/Minor|salesCount|cost|margin|profit|valuation/i);
      expect(res.body).not.toContain('Rice');
      expect(res.headers['content-type']).not.toMatch(/csv/);
    },
  );
  it.each([...JSON_ROUTES, ...CSV_ROUTES])('%s: Owner and Manager are 200', async (url) => {
    expect((await req('GET', url, fx.s.owner)).statusCode).toBe(200);
    expect((await req('GET', url, fx.s.manager)).statusCode).toBe(200);
  });
  it('an Attendant gets nothing by alternate parameters either', async () => {
    for (const q of [
      '&includeCost=true',
      '&role=owner',
      '&view=full',
      '&format=csv',
      '&kind=stock',
    ]) {
      for (const base of JSON_ROUTES) {
        const url = base + (base.includes('?') ? q : q.replace('&', '?'));
        expect((await req('GET', url, fx.s.attendant)).statusCode, url).toBe(403);
      }
      expect(
        (
          await req(
            'GET',
            `/reports/export.csv?kind=stock&from=2029-12-31&to=2030-01-06${q}`,
            fx.s.attendant,
          )
        ).statusCode,
      ).toBe(403);
    }
  });
});

describe('tenant isolation', () => {
  it("never shows another business's sales, products or exports", async () => {
    const other = await shop({ businessName: 'Other Foods' });
    const p = await product(other.owner, 'Other Secret Product');
    await pushEvents(other.owner, [
      stockIn(p, 9, '2030-01-01T08:00:00.000Z'),
      sale(p, 1, 123_456_789, '2030-01-03T09:00:00.000Z'),
    ]);
    for (const url of [...JSON_ROUTES, ...CSV_ROUTES]) {
      const res = await req('GET', url, fx.s.owner);
      expect(res.body, url).not.toContain('Other Secret Product');
      expect(res.body, url).not.toContain('123456789');
      expect(res.body, url).not.toContain('1234567.89');
    }
    const theirs = await req(
      'GET',
      '/reports/export.csv?kind=sales&from=2030-01-01&to=2030-01-31',
      other.owner,
    );
    expect(theirs.body).toContain('Other Secret Product');
    expect(theirs.body).not.toContain('Rice');
    // the query string carries no business id that could be honoured
    const spoof = await req(
      'GET',
      `/reports/sales?from=2030-01-01&to=2030-01-31&businessId=${other.businessId}`,
      fx.s.owner,
    );
    expect(spoof.json<{ salesMinor: number }>().salesMinor).toBe(14300);
  });
});

// --------------------------------------------------------------------------------------------
// CSV
// --------------------------------------------------------------------------------------------
/** A small RFC 4180 reader, written separately from the writer under test. */
function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charAt(i);
    if (q) {
      if (c === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r' && t[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const csv = async (query: string, token = fx.s.owner) => {
  const res = await req('GET', `/reports/export.csv?${query}`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res;
};

describe('CSV exports', () => {
  it('sets the file headers, BOM and a stable header row', async () => {
    const res = await csv('kind=sales&from=2029-12-31&to=2030-01-07');
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="sales-2029-12-31_2030-01-07.csv"',
    );
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.startsWith('\uFEFF')).toBe(true);
    expect(parseCsv(res.body)[0]).toEqual([
      'Date',
      'Time',
      'Product',
      'Quantity',
      'Unit',
      'Unit price',
      'Total',
      'Voided',
      'Sale id',
    ]);
  });

  it('exports every sale with local dates, exact money and the void flag', async () => {
    const rows = parseCsv((await csv('kind=sales&from=2029-12-31&to=2030-01-07')).body).slice(1);
    expect(rows).toHaveLength(7); // 6 counted sales + the voided one
    expect(rows.map((r) => `${r[0]} ${r[1]} ${r[6]}${r[7] === 'yes' ? ' void' : ''}`)).toEqual([
      '2029-12-31 00:30 10.00',
      '2030-01-02 11:00 50.00',
      '2030-01-02 12:00 25.00',
      '2030-01-03 10:00 5.00 void',
      '2030-01-03 11:00 3.00',
      '2030-01-04 11:00 60.00',
      '2030-01-07 00:30 5.00',
    ]);
    const total = rows
      .filter((r) => r[7] !== 'yes')
      .reduce((t, r) => t + Math.round(Number(r[6]) * 100), 0);
    expect(total).toBe(15300);
  });

  it('escapes commas and quotes, keeps Unicode, and neutralises formulas', async () => {
    const res = await csv('kind=sales&from=2029-12-31&to=2030-01-07');
    expect(res.body).toContain('"Ọbẹ̀ ẹ̀gúsí, ""extra"""');
    expect(res.body).toContain('"\'=HYPERLINK(""http://evil.example"",""x"")"');
    const names = parseCsv(res.body)
      .slice(1)
      .map((r) => r[2]);
    expect(names).toContain(EGUSI);
    expect(names).toContain(`'${INJECTED}`);
    expect(names.some((n) => n?.startsWith('='))).toBe(false);
  });

  it('exports the stock list with quantities only', async () => {
    const rows = parseCsv((await csv('kind=stock')).body);
    expect(rows[0]).toEqual([
      'Product',
      'Category',
      'SKU',
      'Unit',
      'In stock',
      'Reorder level',
      'Nearest expiry',
      'Low stock',
    ]);
    const byName = new Map(rows.slice(1).map((r) => [r[0], r]));
    expect(byName.get('Rice')?.slice(3)).toEqual(['kg', '82', '50', '', '']);
    expect(byName.get(EGUSI)?.slice(3)).toEqual(['kg', '16', '20', '', 'yes']);
    expect(byName.get('Palm oil')?.slice(3)).toEqual(['kg', '10', '0', '', '']);
    expect(byName.has(`'${INJECTED}`)).toBe(true);
  });

  it('exports movers, waste, weekly and summary', async () => {
    const movers = parseCsv((await csv('kind=movers&from=2029-12-31&to=2030-01-06')).body);
    expect(movers[1]).toEqual(['Top seller', '1', 'Rice', 'kg', '17', '85.00', '']);
    expect(movers.some((r) => r[0] === 'Slow mover' && r[2] === 'Palm oil' && r[6] === '10')).toBe(
      true,
    );
    const waste = parseCsv((await csv('kind=waste&from=2029-12-31&to=2030-01-06')).body);
    expect(waste).toEqual([
      [
        'Source',
        'Reason',
        'Product',
        'Unit',
        'Quantity',
        'Events for reason',
        'Value (known cost)',
        'Quantity without cost',
      ],
      ['adjustment', 'correction', EGUSI, 'kg', '2', '1', '20.00', '0'],
      ['spoilage', 'damaged', EGUSI, 'kg', '1', '1', '10.00', '0'],
    ]);
    const weekly = parseCsv((await csv('kind=weekly&weekOf=2030-01-03')).body);
    expect(weekly[0]).toEqual([
      'Weekly summary',
      '2029-12-31',
      '2030-01-06',
      'Africa/Lagos',
      'NGN',
    ]);
    expect(weekly.find((r) => r[0] === 'Sales')?.[1]).toBe('148.00');
    expect(weekly.find((r) => r[0] === 'Gross margin on costed sales')?.[1]).toBe('-72.00');
    expect(weekly.find((r) => r[0] === 'Margin % of costed sales')?.[1]).toBe('-48.7');
    expect(weekly.find((r) => r[0] === 'Cost coverage % of sales value')?.[1]).toBe('100.0');
    const summary = parseCsv((await csv('kind=summary&from=2029-12-31&to=2030-01-06')).body);
    expect(summary.find((r) => r[0] === 'Stock value (known cost)')?.[1]).toBe('1090.00');
    expect(summary.find((r) => r[0] === 'Stock value covers all stock')?.[1]).toBe('no');
  });

  it('records each export in the audit log without the figures', async () => {
    const rows = await ownerQuery<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE business_id=$1 AND action='report.exported' ORDER BY created_at`,
      [fx.s.businessId],
    );
    expect(rows.length).toBeGreaterThan(5);
    expect(Object.keys(rows[0]?.metadata ?? {}).sort()).toEqual(['from', 'kind', 'to']);
  });

  it('streams a large export in pages without losing or repeating a row, ties included', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Bulk item');
    const dev = (
      await ownerQuery<{ id: string; user_id: string }>(
        `SELECT d.id, a.id AS user_id FROM device d
           JOIN app_user a ON a.business_id = d.business_id WHERE d.business_id=$1 LIMIT 1`,
        [s.businessId],
      )
    )[0];
    expect(dev).toBeDefined();
    const N = 2503; // more than two pages of 1000, not a multiple of the page size
    await ownerQuery(
      `INSERT INTO stock_event (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
       SELECT g, $1, g, $2, $3, 'sale', $4,
              jsonb_build_object('unitId', $5::text, 'qty', 1, 'qtyBase', 1, 'unitPriceMinor', 150, 'totalMinor', 150),
              -- 700 rows share one instant: the page cursor must break ties by id
              CASE WHEN n <= 700 THEN timestamptz '2030-02-01 10:00:00+00'
                   ELSE timestamptz '2030-02-01 10:00:00+00' + (n * interval '1 second') END,
              n
         FROM (SELECT gen_random_uuid() AS g, n FROM generate_series(1, ${N}) AS n) x`,
      [s.businessId, dev?.id, dev?.user_id, p.id, p.kg],
    );
    const res = await req(
      'GET',
      '/reports/export.csv?kind=sales&from=2030-02-01&to=2030-02-28',
      s.owner,
    );
    expect(res.statusCode).toBe(200);
    const rows = parseCsv(res.body).slice(1);
    expect(rows).toHaveLength(N);
    expect(new Set(rows.map((r) => r[8])).size).toBe(N);
    const report = await get<{ salesMinor: number; salesCount: number }>(
      '/reports/sales?from=2030-02-01&to=2030-02-28',
      s.owner,
    );
    expect(report.salesCount).toBe(N);
    expect(report.salesMinor).toBe(N * 150);
    expect(rows.reduce((t, r) => t + Math.round(Number(r[6]) * 100), 0)).toBe(N * 150);
  });
});
