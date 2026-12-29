import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * D-086: "stock is actually N" holds when the phone that recorded the sale had a clock ahead of the
 * server's. Run with the event cache on and off.
 */
describe.each([
  ['with the event cache', '100000'],
  ['without the event cache', '0'],
])('adjusting stock %s', (_name, maxEvents) => {
  let api: Api;
  beforeAll(async () => {
    api = await startApi({ env: { STOCK_CACHE_MAX_EVENTS: maxEvents } });
  });
  afterAll(async () => {
    await api.close();
  });

  /** A time relative to the application's clock, never the machine's. */
  const at = (seconds: number) =>
    new Date(api.clock.now().getTime() + seconds * 1000).toISOString();

  async function shop() {
    const token = (await api.register()).owner.accessToken;
    const req = async <T>(method: 'GET' | 'POST', url: string, body?: unknown): Promise<T> => {
      const res = await api.call(method, url, { token, body });
      expect(res.statusCode, res.body).toBeLessThan(300);
      return res.body === '' ? (undefined as T) : res.json<T>();
    };
    const id = randomUUID();
    const unit = randomUUID();
    await req('POST', '/products', {
      id,
      name: 'Garri',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        {
          id: unit,
          name: 'kg',
          factor: 1,
          isBase: true,
          isDefaultSale: true,
          allowFraction: true,
        },
      ],
    });
    const event = (type: string, seconds: number, payload: object) => ({
      id: randomUUID(),
      type,
      productId: id,
      occurredAt: at(seconds),
      payload,
    });
    const sale = (qty: number, seconds: number) =>
      event('sale', seconds, {
        unitId: unit,
        qty,
        qtyBase: qty,
        unitPriceMinor: 500,
        totalMinor: qty * 500,
      });
    const stockIn = (qty: number, seconds: number) =>
      event('stock_in', seconds, {
        batchId: randomUUID(),
        unitId: unit,
        qty,
        qtyBase: qty,
        totalCostMinor: qty * 100,
      });
    const count = (qty: number, seconds: number) =>
      event('count', seconds, {
        countSessionId: randomUUID(),
        expectedBase: 0,
        countedBase: qty,
        unitId: unit,
        countedQty: qty,
      });
    const push = (...events: object[]) => req('POST', '/sync/events', { events });
    const onHand = async () =>
      (await req<{ productId: string; qtyOnHandBase: number }[]>('GET', '/stock')).find(
        (l) => l.productId === id,
      )?.qtyOnHandBase;
    const openFlags = async () =>
      (await req<{ id: string; kind: string }[]>('GET', '/sync/conflicts?status=open')).filter(
        (f) => f.kind === 'negative_stock',
      );
    const resolve = async (body: object) => {
      const [flag] = await openFlags();
      expect(flag).toBeDefined();
      await req('POST', `/sync/conflicts/${flag?.id}/resolve`, body);
    };
    const types = async () => {
      const c = await api.db.ownerClient();
      try {
        const res = await c.query<{ type: string }>(
          'SELECT type FROM stock_event WHERE product_id = $1 ORDER BY seq',
          [id],
        );
        return res.rows.map((r) => r.type);
      } finally {
        await c.end();
      }
    };
    return { push, sale, stockIn, count, onHand, openFlags, resolve, types };
  }

  it.each([
    ['a minute', 60],
    ['two days', 172_800],
  ])('with the sale dated %s ahead, and later sales still count', async (_label, ahead) => {
    const s = await shop();
    await s.push(s.sale(1, ahead));
    expect(await s.onHand()).toBe(-1); // read first, so a cached log has to notice the change
    await s.resolve({ action: 'adjust', qtyBase: 7 });
    expect(await s.onHand()).toBe(7);
    expect(await s.types()).toContain('adjustment');
    // a phone with the right clock sells afterwards: the adjustment must not swallow it
    api.clock.advanceSeconds(5);
    await s.push(s.sale(2, 0));
    expect(await s.onHand()).toBe(5);
    expect(await s.openFlags()).toEqual([]);
  });

  it('with a delivery dated ahead as well', async () => {
    const s = await shop();
    await s.push(s.stockIn(2, 60), s.sale(5, 90));
    await s.resolve({ action: 'adjust', qtyBase: 3 });
    expect(await s.onHand()).toBe(3);
  });

  it('with a count dated ahead, which would otherwise replace the figure', async () => {
    const s = await shop();
    await s.push(s.count(1, 60), s.sale(4, 90));
    await s.resolve({ action: 'adjust', qtyBase: 7 });
    expect(await s.onHand()).toBe(7);
    // a sale dated before that count is still replaced by it (replay order, D-057); later ones count
    api.clock.advanceSeconds(120);
    await s.push(s.sale(1, 0));
    expect(await s.onHand()).toBe(6);
  });

  it('with nothing dated ahead records a count, which covers late offline sales', async () => {
    const s = await shop();
    await s.push(s.sale(1, -30));
    await s.resolve({ action: 'adjust', qtyBase: 7 });
    expect(await s.types()).toEqual(['sale', 'count']);
    // queued offline before the count and delivered after it: already part of what was counted
    await s.push(s.sale(2, -20));
    expect(await s.onHand()).toBe(7);
  });

  it('voids a sale dated ahead', async () => {
    const s = await shop();
    await s.push(s.sale(2, 3600));
    await s.resolve({ action: 'void' });
    expect(await s.onHand()).toBe(0);
    expect(await s.types()).toEqual(['sale', 'sale_void']);
  });
});
