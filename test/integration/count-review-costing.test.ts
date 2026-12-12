import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Merge check (main's DEF-028 count review + D-005 exact costing): a count that an Owner or Manager
 * confirms becomes `count` events, and those flow through the costing replay. A loss is valued at
 * the exact known cost; a gain is never given a value; an Attendant sees none of it.
 */
let api: Api;
beforeAll(async () => {
  api = await startApi();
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
const minutesAgo = (m: number): string =>
  new Date(api.clock.now().getTime() - m * 60_000).toISOString();

async function product(token: string, name: string) {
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

describe('confirmed count reviews and exact costing', () => {
  it('values a confirmed loss at known cost, gives a gain no value, hides it from the Attendant', async () => {
    const t = await api.register();
    const owner = t.owner.accessToken;
    const manager = (await api.addStaff(owner, 'manager')).accessToken;
    const attendant = await api.addStaff(owner, 'attendant');
    const loss = await product(owner, 'Loss');
    const gain = await product(owner, 'Gain');
    const stockIn = (p: { id: string; kg: string }, qty: number, total: number) => ({
      id: randomUUID(),
      type: 'stock_in',
      productId: p.id,
      occurredAt: minutesAgo(120),
      payload: { batchId: randomUUID(), unitId: p.kg, qty, qtyBase: qty, totalCostMinor: total },
    });
    const pushed = await req('POST', '/sync/events', owner, {
      events: [stockIn(loss, 10, 1000), stockIn(gain, 5, 500)],
    });
    expect(pushed.statusCode, pushed.body).toBe(200);

    const body = {
      id: randomUUID(),
      businessId: t.businessId,
      countedByUserId: attendant.user.id,
      deviceId: 'phone-1',
      scope: 'partial',
      startedAt: minutesAgo(40),
      submittedAt: minutesAgo(10),
      lines: [
        // 3 kg missing: expected 10, counted 7
        {
          productId: loss.id,
          unitId: loss.kg,
          countedQty: '7',
          countedBase: '7',
          expectedBase: '10',
          countedAt: minutesAgo(30),
        },
        // 3 kg found: expected 5, counted 8
        {
          productId: gain.id,
          unitId: gain.kg,
          countedQty: '8',
          countedBase: '8',
          expectedBase: '5',
          countedAt: minutesAgo(30),
        },
      ],
    };
    const sent = await req('POST', '/stock/counts', attendant.accessToken, body);
    expect(sent.statusCode, sent.body).toBe(200);
    const confirmed = await req('POST', `/stock/counts/${body.id}/confirm`, manager, {
      acknowledgeChangesSinceCount: true,
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);

    const day = api.clock.now().toISOString().slice(0, 10);
    const waste = await req('GET', `/reports/waste?from=${day}&to=${day}`, owner);
    expect(waste.statusCode, waste.body).toBe(200);
    const w = waste.json<{
      valueMinor: number;
      groups: {
        source: string;
        reason: string;
        valueMinor: number;
        products: { name: string }[];
      }[];
    }>();
    // only the loss is waste: 3 kg x 100 = 300; the 3 kg found are not valued
    expect(w.groups).toHaveLength(1);
    expect(w.groups[0]).toMatchObject({ source: 'count', valueMinor: 300 });
    expect(w.groups[0]?.products.map((p) => p.name)).toEqual(['Loss']);
    expect(w.valueMinor).toBe(300);

    const sv = await req('GET', '/reports/stock-value', owner);
    const v = sv.json<{
      valueMinor: number;
      complete: boolean;
      products: { name: string; valueMinor: number; unvaluedQtyBase: string }[];
    }>();
    const by = new Map(v.products.map((p) => [p.name, p]));
    expect(by.get('Loss')).toMatchObject({ valueMinor: 700, unvaluedQtyBase: '0' });
    // the batch is still worth its 5 kg of cost; the 3 kg found have no cost and are not valued
    expect(by.get('Gain')).toMatchObject({ valueMinor: 500, unvaluedQtyBase: '3' });
    expect(v.valueMinor).toBe(1200);
    expect(v.complete).toBe(false);

    for (const url of [`/reports/waste?from=${day}&to=${day}`, '/reports/stock-value']) {
      const res = await req('GET', url, attendant.accessToken);
      expect(res.statusCode, url).toBe(403);
      expect(res.body).not.toMatch(/Minor|valuation/i);
    }
    const stock = await req('GET', '/stock', attendant.accessToken);
    expect(stock.body).not.toMatch(/valueMinor|costPerBase/);
  });
});
