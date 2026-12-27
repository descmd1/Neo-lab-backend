import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StockEventCache } from '../../src/modules/inventory/event-cache.js';
import { startApi, type Api, type Session, type Tenant } from '../support/api.js';

/** D-081: the stock log is cached between requests and one product's history can be read in pages. */
/** instances on one database must accept each other's tokens */
const env = { AUTH_JWT_SECRET: randomBytes(48).toString('base64') };
let api: Api;
/** a second instance on the same database with the cache off: the reference answer */
let uncached: Api;
beforeAll(async () => {
  api = await startApi({ env });
  uncached = await startApi({
    db: api.db,
    clock: api.clock,
    env: { ...env, STOCK_CACHE_MAX_EVENTS: '0' },
  });
});
afterAll(async () => {
  await uncached.app.close();
  await api.close();
});

interface Item {
  productId: string;
  unitId: string;
}
async function addProduct(t: Tenant): Promise<Item> {
  const productId = randomUUID();
  const unitId = randomUUID();
  const res = await api.call('POST', '/products', {
    token: t.owner.accessToken,
    body: {
      id: productId,
      name: `Rice ${productId.slice(0, 8)}`,
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        {
          id: unitId,
          name: 'kg',
          factor: 1,
          isBase: true,
          isDefaultSale: true,
          allowFraction: true,
        },
      ],
    },
  });
  expect(res.statusCode, res.body).toBe(204);
  return { productId, unitId };
}
const ago = (minutes: number) =>
  new Date(api.clock.now().getTime() - minutes * 60_000).toISOString();
const delivery = (p: Item, qty: number, minutes: number) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.productId,
  occurredAt: ago(minutes),
  payload: {
    batchId: randomUUID(),
    unitId: p.unitId,
    qty,
    qtyBase: qty,
    totalCostMinor: qty * 100,
  },
});
const sale = (p: Item, qty: number, minutes: number) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.productId,
  occurredAt: ago(minutes),
  payload: { unitId: p.unitId, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
async function push(who: Session, events: unknown[], on: Api = api) {
  const res = await on.call('POST', '/sync/events', { token: who.accessToken, body: { events } });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ rejected: unknown[] }>().rejected).toEqual([]);
}
async function get<T>(url: string, who: Session, on: Api = api): Promise<T> {
  const res = await on.call('GET', url, { token: who.accessToken });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
}
interface Level {
  productId: string;
  qtyOnHandBase: number;
}
const onHand = async (who: Session, p: Item, on: Api = api) =>
  (await get<Level[]>('/stock', who, on)).find((l) => l.productId === p.productId)?.qtyOnHandBase;
/** what the cached instance answers must be exactly what a fresh replay answers */
async function agrees(who: Session) {
  for (const url of ['/stock', '/suppliers/cost-history'])
    expect(await get(url, who), url).toEqual(await get(url, who, uncached));
  const cached = await get<{ stock: unknown; batches: unknown }>('/sync/pull', who);
  const fresh = await get<{ stock: unknown; batches: unknown }>('/sync/pull', who, uncached);
  expect(cached.stock).toEqual(fresh.stock);
  expect(cached.batches).toEqual(fresh.batches);
}

describe('cached stock log', () => {
  it('follows new, backdated and other-instance events exactly, per business', async () => {
    const a = await api.register();
    const b = await api.register();
    const pa = await addProduct(a);
    const pb = await addProduct(b);
    await push(a.owner, [delivery(pa, 100, 500)]);
    await push(b.owner, [delivery(pb, 7, 500)]);
    expect(await onHand(a.owner, pa)).toBe(100);
    expect(await onHand(b.owner, pb)).toBe(7);
    await push(a.owner, [sale(pa, 10, 60)]);
    expect(await onHand(a.owner, pa)).toBe(90);
    // dated before events already cached
    await push(a.owner, [sale(pa, 5, 300), delivery(pa, 20, 400)]);
    expect(await onHand(a.owner, pa)).toBe(105);
    // written by another process
    await push(a.owner, [sale(pa, 1, 1)], uncached);
    expect(await onHand(a.owner, pa)).toBe(104);
    expect(await onHand(b.owner, pb)).toBe(7);
    await agrees(a.owner);
    await agrees(b.owner);
    expect((await get<Level[]>('/stock', b.owner)).map((l) => l.productId)).toEqual([pb.productId]);
  });

  it('stays right under concurrent sales and reads', async () => {
    const t = await api.register();
    const p = await addProduct(t);
    await push(t.owner, [delivery(p, 100, 100)]);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0 ? push(t.owner, [sale(p, 1, 20 - i)]) : onHand(t.owner, p),
      ),
    );
    expect(await onHand(t.owner, p)).toBe(90);
    await agrees(t.owner);
  });

  it('keeps nothing from a write that is rolled back', async () => {
    const t = await api.register();
    const p = await addProduct(t);
    await push(t.owner, [delivery(p, 10, 100)]);
    expect(await onHand(t.owner, p)).toBe(10);
    const owner = await api.db.ownerClient();
    try {
      // make the push fail after its events were inserted and replayed
      await owner.query(`CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$`);
      await owner.query(`CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON stock_event
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit()`);
      const res = await api.call('POST', '/sync/events', {
        token: t.owner.accessToken,
        body: { events: [sale(p, 4, 1)] },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    } finally {
      await owner.query('DROP TRIGGER IF EXISTS fail_commit ON stock_event');
      await owner.query('DROP FUNCTION IF EXISTS fail_commit');
      await owner.end();
    }
    expect(await onHand(t.owner, p)).toBe(10);
    await push(t.owner, [sale(p, 1, 1)]);
    expect(await onHand(t.owner, p)).toBe(9);
  });

  it('holds no more events than the limit and answers the same past it', async () => {
    const small = await startApi({
      db: api.db,
      clock: api.clock,
      env: { ...env, STOCK_CACHE_MAX_EVENTS: '5' },
    });
    try {
      const cache = small.app.get(StockEventCache);
      const shops: { t: Tenant; p: Item }[] = [];
      for (const n of [3, 3, 9]) {
        const t = await api.register();
        const p = await addProduct(t);
        await push(t.owner, [
          delivery(p, 50, 100),
          ...Array.from({ length: n - 1 }, (_, i) => sale(p, 1, 50 - i)),
        ]);
        shops.push({ t, p });
      }
      for (const [i, expected] of [48, 48, 42].entries()) {
        const s = shops[i];
        if (s === undefined) throw new Error('missing');
        expect(await onHand(s.t.owner, s.p, small)).toBe(expected);
        expect(cache.size).toBeLessThanOrEqual(5);
      }
    } finally {
      await small.app.close();
    }
  });

  it('keeps balances exact over a long history', async () => {
    const t = await api.register();
    const p = await addProduct(t);
    await push(t.owner, [delivery(p, 1000, 10_000)]);
    for (let batch = 0; batch < 5; batch++)
      await push(
        t.owner,
        Array.from({ length: 500 }, (_, i) => sale(p, 0.1, 9000 - batch * 500 - i)),
      );
    expect(await onHand(t.owner, p)).toBe(750);
    await agrees(t.owner);
  }, 60_000);
});

describe('movement pages', () => {
  interface Movement {
    eventId: string;
  }
  let t: Tenant;
  let p: Item;
  let all: Movement[];
  const url = () => `/stock/${p.productId}/movements`;

  beforeAll(async () => {
    t = await api.register();
    p = await addProduct(t);
    await push(t.owner, [
      delivery(p, 2000, 2000),
      ...Array.from({ length: 499 }, (_, i) => sale(p, 1, 1500 - i)),
    ]);
    await push(
      t.owner,
      Array.from({ length: 101 }, (_, i) => sale(p, 1, 500 - i)),
    );
    all = await get<Movement[]>(url(), t.owner);
  }, 60_000);

  it('returns everything without a limit, as before', () => {
    expect(all).toHaveLength(601);
  });

  it('walks back through the whole history without gaps or repeats', async () => {
    const pages: Movement[] = [];
    let before = '';
    for (;;) {
      const page = await get<Movement[]>(`${url()}?limit=200${before}`, t.owner);
      if (page.length === 0) break;
      pages.unshift(...page);
      before = `&before=${page[0]?.eventId ?? ''}`;
    }
    expect(pages).toEqual(all);
  });

  it('handles the edges', async () => {
    expect(await get(`${url()}?limit=1`, t.owner)).toEqual(all.slice(-1));
    expect(await get(`${url()}?limit=500`, t.owner)).toEqual(all.slice(-500));
    expect(await get(`${url()}?before=${all[0]?.eventId ?? ''}`, t.owner)).toEqual([]);
    expect(await get(`${url()}?before=${all[3]?.eventId ?? ''}`, t.owner)).toEqual(all.slice(0, 3));
    for (const bad of [
      'limit=0',
      'limit=501',
      'limit=x',
      'limit=1.5',
      'before=nope',
      `before=${randomUUID()}`,
    ]) {
      const res = await api.call('GET', `${url()}?${bad}`, { token: t.owner.accessToken });
      expect(res.statusCode, bad).toBe(400);
    }
  });

  it('keeps tenant and role rules on pages', async () => {
    const other = await api.register();
    const res = await api.call('GET', `${url()}?limit=10`, { token: other.owner.accessToken });
    expect(res.statusCode).toBe(404);
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    const page = await get<Record<string, unknown>[]>(`${url()}?limit=10`, attendant);
    expect(page).toHaveLength(10);
    expect(JSON.stringify(page)).not.toMatch(/cost|userId|deviceId/i);
  });
});
