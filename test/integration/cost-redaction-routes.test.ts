import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COST_FIELD_NAMES } from '../../src/modules/auth/cost-redaction.interceptor.js';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 9, Group 1: cost redaction on the two routes the Prompt 9 assessment flagged
 * (`GET /suppliers/cost-history`, `GET /sync/pull`), and a detector for cost-bearing field names
 * that the interceptor's name list does not know about. Real application, real PostgreSQL.
 */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const req = (method: 'GET' | 'POST' | 'PUT', url: string, token: string, body?: unknown) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: { authorization: `Bearer ${token}` },
  });

/** Every property name found anywhere in a parsed JSON value. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value !== null && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  return out;
}
const costKeysIn = (value: unknown): string[] =>
  [...keysOf(value)].filter((k) => COST_FIELD_NAMES.has(k)).sort();

interface Shop {
  businessId: string;
  owner: string;
  manager: string;
  attendant: string;
}
async function shop(overrides: Record<string, unknown> = {}): Promise<Shop> {
  const t = await api.register(overrides);
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    businessId: t.businessId,
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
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

const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();

const stockIn = (p: Prod, qty: number, totalCostMinor: number, supplierId?: string, ago = 60) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at(ago),
  payload: {
    batchId: randomUUID(),
    unitId: p.kg,
    qty,
    qtyBase: qty,
    totalCostMinor,
    ...(supplierId === undefined ? {} : { supplierId }),
  },
});
const sale = (p: Prod, qty: number) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at(30),
  payload: { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
async function push(token: string, events: unknown[]): Promise<void> {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ rejected: unknown[] }>().rejected).toEqual([]);
}

/**
 * A shop in which every kind of cost data exists: deliveries with cost (two suppliers), a sale,
 * a purchase order whose lines carry an expected cost, and a supplier.
 */
interface Rich {
  s: Shop;
  rice: Prod;
  beans: Prod;
  supplierA: string;
  supplierB: string;
}
async function richShop(overrides: Record<string, unknown> = {}): Promise<Rich> {
  const s = await shop(overrides);
  const rice = await product(s.owner, 'Rice');
  const beans = await product(s.owner, 'Beans');
  const supplierA = randomUUID();
  const supplierB = randomUUID();
  for (const [id, name] of [
    [supplierA, 'Supplier A'],
    [supplierB, 'Supplier B'],
  ] as const) {
    const r = await req('PUT', `/suppliers/${id}`, s.owner, {
      name,
      phone: '+2348000000000',
      leadTimeDays: 2,
    });
    expect(r.statusCode, r.body).toBe(204);
  }
  await push(s.owner, [
    stockIn(rice, 10, 1000, supplierA, 120),
    stockIn(rice, 10, 1500, supplierB, 90),
    stockIn(beans, 4, 800, supplierA, 100),
    sale(rice, 3),
  ]);
  const po = await req('PUT', `/purchase-orders/${randomUUID()}`, s.owner, {
    supplierId: supplierA,
    status: 'draft',
    lines: [{ productId: rice.id, unitId: rice.kg, qty: 5, expectedCostPerUnitMinor: 120 }],
  });
  expect(po.statusCode, po.body).toBe(204);
  return { s, rice, beans, supplierA, supplierB };
}

describe('GET /suppliers/cost-history', () => {
  let f: Rich;
  beforeAll(async () => {
    f = await richShop();
  });

  it('gives the Owner and the Manager the cost points, and filters work', async () => {
    for (const token of [f.s.owner, f.s.manager]) {
      const all = await req('GET', '/suppliers/cost-history', token);
      expect(all.statusCode, all.body).toBe(200);
      const points =
        all.json<{ productId: string; supplierId?: string; costPerBaseMinor: number }[]>();
      // rice 1000/10 = 100, rice 1500/10 = 150, beans 800/4 = 200
      expect(points.map((p) => p.costPerBaseMinor).sort((a, b) => a - b)).toEqual([100, 150, 200]);

      const byProduct = await req('GET', `/suppliers/cost-history?productId=${f.rice.id}`, token);
      expect(byProduct.json<unknown[]>()).toHaveLength(2);
      const bySupplier = await req(
        'GET',
        `/suppliers/cost-history?supplierId=${f.supplierB}`,
        token,
      );
      expect(
        bySupplier.json<{ costPerBaseMinor: number }[]>().map((p) => p.costPerBaseMinor),
      ).toEqual([150]);
    }
  });

  it('gives an Attendant exactly an empty list, with and without filters, and no cost anywhere in the body', async () => {
    for (const url of [
      '/suppliers/cost-history',
      `/suppliers/cost-history?productId=${f.rice.id}`,
      `/suppliers/cost-history?supplierId=${f.supplierA}`,
      `/suppliers/cost-history?productId=${f.beans.id}&supplierId=${f.supplierA}`,
    ]) {
      const res = await req('GET', url, f.s.attendant);
      expect(res.statusCode, url).toBe(200);
      expect(res.json<unknown[]>(), url).toEqual([]);
      expect(res.body, url).not.toMatch(/cost|Minor/i);
    }
  });

  it('does not show one business the cost history of another, even by naming its ids', async () => {
    const other = await richShop({ currency: 'GBP', timezone: 'Europe/London' });
    // the other business's Owner passes OUR product and supplier ids
    const res = await req(
      'GET',
      `/suppliers/cost-history?productId=${f.rice.id}&supplierId=${f.supplierA}`,
      other.s.owner,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json<unknown[]>()).toEqual([]);
    // and its own list holds only its own three points
    const own = await req('GET', '/suppliers/cost-history', other.s.owner);
    expect(own.json<unknown[]>()).toHaveLength(3);
  });
});

describe('GET /sync/pull', () => {
  let f: Rich;
  beforeAll(async () => {
    f = await richShop();
  });

  const pull = async (token: string, since?: string) => {
    const res = await req(
      'GET',
      `/sync/pull${since === undefined ? '' : `?since=${since}`}`,
      token,
    );
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{
      changeCursor: string;
      batches: { costPerBaseMinor?: number }[];
      stock: { valueMinor?: number }[];
      purchaseOrders: { lines: { expectedCostPerUnitMinor?: number }[] }[];
    }>();
  };

  it('gives the Owner and the Manager cost fields (so an empty fixture cannot make the next test pass)', async () => {
    for (const token of [f.s.owner, f.s.manager]) {
      const body = await pull(token);
      expect(body.batches.some((b) => b.costPerBaseMinor !== undefined)).toBe(true);
      expect(body.stock.some((l) => l.valueMinor !== undefined)).toBe(true);
      expect(body.purchaseOrders[0]?.lines[0]?.expectedCostPerUnitMinor).toBe(120);
      expect(costKeysIn(body).length).toBeGreaterThan(0);
    }
  });

  it('gives an Attendant no key from the cost list anywhere, in a full pull and in a delta pull', async () => {
    const full = await pull(f.s.attendant);
    expect(full.batches.length).toBeGreaterThan(0);
    expect(full.purchaseOrders.length).toBeGreaterThan(0);
    expect(costKeysIn(full)).toEqual([]);

    // a delta from the start, and a delta after a further delivery and a new purchase order
    expect(costKeysIn(await pull(f.s.attendant, '0'))).toEqual([]);
    const cursor = full.changeCursor;
    await push(f.s.owner, [stockIn(f.rice, 5, 900, f.supplierB, 10)]);
    const po = await req('PUT', `/purchase-orders/${randomUUID()}`, f.s.owner, {
      supplierId: f.supplierB,
      status: 'sent',
      lines: [{ productId: f.beans.id, unitId: f.beans.kg, qty: 2, expectedCostPerUnitMinor: 210 }],
    });
    expect(po.statusCode, po.body).toBe(204);
    const delta = await pull(f.s.attendant, cursor);
    expect(delta.purchaseOrders.length).toBeGreaterThan(0);
    expect(costKeysIn(delta)).toEqual([]);
    // the Owner's delta of the same change does carry the expected cost
    const ownerDelta = await pull(f.s.owner, cursor);
    expect(ownerDelta.purchaseOrders[0]?.lines[0]?.expectedCostPerUnitMinor).toBe(210);
  });
});

/**
 * The interceptor removes cost by property NAME. A cost-bearing field with a name that is not on
 * the list would not be removed. This walks every GET route an Attendant can reach, on a shop that
 * has every kind of cost data, and fails on any property whose name looks like money-in-the-business
 * and is not on the short reviewed allowlist. A failure here means: either the field is harmless
 * (add it to the allowlist with a reason) or it leaks (add it to COST_FIELD_NAMES).
 */
describe('cost-field name gap detector (Attendant, every reachable GET route)', () => {
  /** keys that look like money but are not what the business paid; each one with its reason */
  const REVIEWED_ALLOWLIST: Record<string, string> = {
    priceMinor: 'selling price, not cost (cost-redaction.test.ts keeps it on purpose)',
    unitPriceMinor: 'selling price',
    totalMinor: 'sale total (revenue), part of a sale the Attendant recorded',
    defaultPriceMinor: 'selling price',
  };
  const SUSPICIOUS = /cost|margin|profit|valuation|value|worth|paid/i;

  it('finds no suspicious property name that the interceptor does not already remove', async () => {
    const f = await richShop();
    // an alert, a count review, a conflict and a staff invite, so those routes return something
    const probes = [
      '/me',
      '/products',
      `/products/${f.rice.id}`,
      `/products/${f.rice.id}/units`,
      '/categories',
      '/catalogue',
      '/stock',
      `/stock/${f.rice.id}/batches`,
      `/stock/${f.rice.id}/movements`,
      '/sync/pull',
      '/sync/pull?since=0',
      '/sync/conflicts',
      '/alerts',
      '/stock/counts',
      '/suppliers/cost-history',
    ];
    const found: Record<string, string[]> = {};
    const reached: string[] = [];
    for (const url of probes) {
      const res = await req('GET', url, f.s.attendant);
      if (res.statusCode !== 200) continue;
      reached.push(url);
      const bad = [...keysOf(res.json())].filter(
        (k) => SUSPICIOUS.test(k) && REVIEWED_ALLOWLIST[k] === undefined,
      );
      if (bad.length > 0) found[url] = bad.sort();
    }
    // the detector must really have looked at the routes (a skipped route would hide a leak)
    expect(reached).toEqual(probes);
    expect(found).toEqual({});
  });
});
