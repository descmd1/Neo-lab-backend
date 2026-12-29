import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface Push {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string; code: string; message: string }[];
}
interface Flag {
  id: string;
  kind: string;
  productId: string;
  eventId?: string;
  status: 'open' | 'resolved';
  resolution?: string;
}
interface Pull {
  cursor: string;
  changeCursor: string;
  full: boolean;
  products: { id: string; name: string; category: string; deletedAt?: string; units: unknown[] }[];
  stock: { productId: string; qtyOnHandBase: number; valueMinor?: number }[];
  batches: { id: string; productId: string; qtyRemainingBase: number; costPerBaseMinor?: number }[];
  conflicts: Flag[];
  suppliers: { id: string }[];
  purchaseOrders: { id: string }[];
}

const req = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  token: string,
  body?: unknown,
) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: { authorization: `Bearer ${token}` },
  });

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

interface Shop {
  owner: string;
  manager: string;
  attendant: string;
  attendantId: string;
  businessId: string;
}
async function shop(): Promise<Shop> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  const me = await req('GET', '/auth/me', attendant.accessToken);
  const attendantId = me.json<{ user?: { id: string }; id?: string }>();
  return {
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    attendantId: attendantId.user?.id ?? attendantId.id ?? '',
    businessId: t.businessId,
  };
}

interface Prod {
  id: string;
  kg: string;
  cup: string;
}
async function product(token: string, name = 'Garri', category = ''): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const cup = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name,
    category,
    reorderLevelBase: 0,
    isFavourite: false,
    units: [
      { id: kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
      {
        id: cup,
        name: 'cup',
        factor: 0.25,
        isBase: false,
        isDefaultSale: false,
        allowFraction: false,
      },
    ],
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, kg, cup };
}

const stockIn = (p: Prod, qty: number, extra: Record<string, unknown> = {}, at?: string) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at ?? new Date(Date.now() - 60_000).toISOString(),
  payload: {
    batchId: randomUUID(),
    unitId: p.kg,
    qty,
    qtyBase: qty,
    totalCostMinor: qty * 100,
    ...extra,
  },
});
const sale = (p: Prod, qtyBase: number, at?: string) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at ?? new Date(Date.now() - 30_000).toISOString(),
  payload: {
    unitId: p.kg,
    qty: qtyBase,
    qtyBase,
    unitPriceMinor: 500,
    totalMinor: qtyBase * 500,
  },
});

const push = async (token: string, events: unknown[]): Promise<Push> => {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Push>();
};
const pull = async (token: string, since?: string): Promise<Pull> => {
  const res = await req('GET', `/sync/pull${since === undefined ? '' : `?since=${since}`}`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Pull>();
};
const flags = async (token: string, status?: string): Promise<Flag[]> => {
  const res = await req(
    'GET',
    `/sync/conflicts${status === undefined ? '' : `?status=${status}`}`,
    token,
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Flag[]>();
};

describe('event ingestion and idempotency', () => {
  it('accepts events once; sending the same batch again stores nothing new', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const batch = [stockIn(p, 10), sale(p, 3)];
    const first = await push(s.owner, batch);
    expect(first.accepted).toHaveLength(2);
    const again = await push(s.owner, batch);
    expect(again.accepted).toEqual([]);
    expect(again.duplicates.sort()).toEqual(batch.map((e) => e.id).sort());
    const rows = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE business_id = $1',
      [s.businessId],
    );
    expect(rows[0]?.n).toBe('2');
  });

  it('allocates a gap-free increasing seq to accepted events, in batch order', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = [stockIn(p, 5), stockIn(p, 5), stockIn(p, 5)];
    await push(s.owner, e);
    const rows = await ownerQuery<{ id: string; seq: string }>(
      'SELECT id, seq FROM stock_event WHERE business_id = $1 ORDER BY seq',
      [s.businessId],
    );
    expect(rows.map((r) => r.id)).toEqual(e.map((x) => x.id));
    expect(rows.map((r) => Number(r.seq))).toEqual([1, 2, 3]);
  });

  it('refuses the same id with different content, keeps the original and audits it', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const original = sale(p, 2);
    await push(s.owner, [stockIn(p, 10), original]);
    const tampered = { ...original, payload: { ...original.payload, qtyBase: 9, qty: 9 } };
    const res = await push(s.owner, [tampered]);
    expect(res.accepted).toEqual([]);
    expect(res.duplicates).toEqual([]);
    expect(res.rejected).toEqual([
      expect.objectContaining({ id: original.id, code: 'idempotency_conflict' }),
    ]);
    const stored = await ownerQuery<{ payload: { qtyBase: number } }>(
      'SELECT payload FROM stock_event WHERE id = $1',
      [original.id],
    );
    expect(stored[0]?.payload.qtyBase).toBe(2);
    const audit = await ownerQuery<{ outcome: string; metadata: { eventId: string } }>(
      "SELECT outcome, metadata FROM audit_log WHERE action = 'sync.idempotency_conflict' AND business_id = $1",
      [s.businessId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.outcome).toBe('denied');
    expect(audit[0]?.metadata.eventId).toBe(original.id);
  });

  it('treats the same id with a different timestamp or type as a conflict too', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = stockIn(p, 4);
    await push(s.owner, [e]);
    const later = await push(s.owner, [{ ...e, occurredAt: new Date().toISOString() }]);
    expect(later.rejected[0]?.code).toBe('idempotency_conflict');
  });

  it('handles the same id twice in one batch: the first wins, the second is a duplicate', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = stockIn(p, 4);
    const res = await push(s.owner, [e, e]);
    expect(res.accepted).toEqual([e.id]);
    expect(res.duplicates).toEqual([e.id]);
  });

  it('does not double-store when the same batch is pushed concurrently', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const batch = [stockIn(p, 10), sale(p, 1), sale(p, 2)];
    const results = await Promise.all(
      [1, 2, 3, 4].map(() => req('POST', '/sync/events', s.owner, { events: batch })),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(200);
    const bodies = results.map((r) => r.json<Push>());
    expect(bodies.reduce((n, b) => n + b.accepted.length, 0)).toBe(3);
    expect(bodies.reduce((n, b) => n + b.duplicates.length, 0)).toBe(9);
    const rows = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE business_id = $1',
      [s.businessId],
    );
    expect(rows[0]?.n).toBe('3');
  });

  it('rejects an event on its own without losing the others', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const good = stockIn(p, 5);
    const ghost = { ...stockIn(p, 5), productId: randomUUID() };
    const res = await push(s.owner, [good, ghost, { nonsense: true }]);
    expect(res.accepted).toEqual([good.id]);
    expect(res.rejected.map((r) => r.code).sort()).toEqual(['bad_payload', 'unknown_product']);
  });

  it('limits a batch to 500 events', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const res = await req('POST', '/sync/events', s.owner, {
      events: Array.from({ length: 501 }, () => stockIn(p, 1)),
    });
    expect(res.statusCode).toBe(400);
  });

  it('enforces roles per event type and the attendant void window', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 20)]);
    // an attendant records sales but cannot receive stock
    const denied = await push(s.attendant, [stockIn(p, 1)]);
    expect(denied.rejected[0]?.code).toBe('forbidden');
    const own = sale(p, 1);
    expect((await push(s.attendant, [own])).accepted).toEqual([own.id]);
    const ownerSale = sale(p, 1);
    await push(s.owner, [ownerSale]);
    const voidOf = (saleId: string, at: string) => ({
      id: randomUUID(),
      type: 'sale_void',
      productId: p.id,
      occurredAt: at,
      payload: { saleEventId: saleId },
    });
    // someone else's sale: refused
    const other = await push(s.attendant, [voidOf(ownerSale.id, new Date().toISOString())]);
    expect(other.rejected[0]?.code).toBe('forbidden');
    // own sale but outside 10 minutes: refused
    const late = await push(s.attendant, [
      voidOf(own.id, new Date(Date.parse(own.occurredAt) + 11 * 60_000).toISOString()),
    ]);
    expect(late.rejected[0]?.code).toBe('forbidden');
    // own sale inside the window: accepted
    const ok = voidOf(own.id, new Date(Date.parse(own.occurredAt) + 2 * 60_000).toISOString());
    expect((await push(s.attendant, [ok])).accepted).toEqual([ok.id]);
    // unknown sale
    const unknown = await push(s.owner, [voidOf(randomUUID(), new Date().toISOString())]);
    expect(unknown.rejected[0]?.code).toBe('unknown_sale');
  });

  it('keeps events append-only and tenant-private', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    const e = stockIn(p, 5);
    await push(a.owner, [e]);
    const c = await api.db.ownerClient();
    try {
      await expect(
        c.query('UPDATE stock_event SET type = $2 WHERE id = $1', [e.id, 'sale']),
      ).rejects.toMatchObject({
        code: 'AF001',
      });
      await expect(c.query('DELETE FROM stock_event WHERE id = $1', [e.id])).rejects.toMatchObject({
        code: 'AF001',
      });
    } finally {
      await c.end();
    }
    // another business sees none of it and cannot push for the product
    expect((await pull(b.owner)).stock).toEqual([]);
    const foreign = await push(b.owner, [stockIn(p, 5)]);
    expect(foreign.rejected[0]?.code).toBe('unknown_product');
    expect((await req('GET', `/stock/${p.id}/batches`, b.owner)).statusCode).toBe(404);
  });
});

describe('stock projection', () => {
  it('allocates sales first-expiry-first-out', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const soon = stockIn(p, 5, { expiryDate: '2030-01-10' });
    const later = stockIn(p, 5, { expiryDate: '2030-06-10' });
    await push(s.owner, [later, soon, sale(p, 6)]);
    const res = await req('GET', `/stock/${p.id}/batches`, s.owner);
    expect(res.statusCode, res.body).toBe(200);
    const batches = res.json<Pull['batches']>();
    const byId = new Map(batches.map((b) => [b.id, b.qtyRemainingBase]));
    expect(byId.get(later.payload.batchId as string)).toBe(4);
    expect(byId.has(soon.payload.batchId as string)).toBe(false);
    const levels = (await req('GET', '/stock', s.owner)).json<Pull['stock']>();
    expect(levels.find((l) => l.productId === p.id)?.qtyOnHandBase).toBe(4);
  });

  it('gives the same stock whatever order the events arrive in', async () => {
    const events = (p: Prod) => [
      stockIn(p, 10, { expiryDate: '2030-03-01' }, '2030-01-01T08:00:00.000Z'),
      stockIn(p, 10, { expiryDate: '2030-02-01' }, '2030-01-01T09:00:00.000Z'),
      sale(p, 12, '2030-01-01T10:00:00.000Z'),
      sale(p, 3, '2030-01-01T11:00:00.000Z'),
    ];
    const run = async (order: number[]) => {
      const s = await shop();
      const p = await product(s.owner);
      const e = events(p);
      // fix ids so two runs are comparable
      for (const i of order) await push(s.owner, [e[i]]);
      const levels = (await req('GET', '/stock', s.owner)).json<Pull['stock']>();
      const batches = (await req('GET', `/stock/${p.id}/batches`, s.owner)).json<Pull['batches']>();
      return {
        onHand: levels.find((l) => l.productId === p.id)?.qtyOnHandBase,
        remaining: batches.map((b) => b.qtyRemainingBase).sort(),
      };
    };
    const forward = await run([0, 1, 2, 3]);
    const backward = await run([3, 2, 1, 0]);
    const mixed = await run([2, 0, 3, 1]);
    expect(forward).toEqual({ onHand: 5, remaining: [5] });
    expect(backward).toEqual(forward);
    expect(mixed).toEqual(forward);
  });

  it('flags negative stock and clears the flag when stock is received', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [sale(p, 4)]);
    const open = await flags(s.owner, 'open');
    expect(open.map((f) => f.kind)).toEqual(['negative_stock']);
    await push(s.owner, [stockIn(p, 10)]);
    expect(await flags(s.owner, 'open')).toEqual([]);
    const resolved = await flags(s.owner, 'resolved');
    expect(resolved.map((f) => f.kind)).toEqual(['negative_stock']);
  });

  it('flags an event for a product that was archived', async () => {
    const s = await shop();
    const p = await product(s.owner);
    expect((await req('DELETE', `/products/${p.id}`, s.owner)).statusCode).toBe(204);
    const res = await push(s.owner, [stockIn(p, 2)]);
    expect(res.accepted).toHaveLength(1);
    expect((await flags(s.owner, 'open')).map((f) => f.kind)).toContain('product_deleted');
  });

  it('removes cost from stock, batches and pull for an attendant', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10)]);
    const level = (await req('GET', '/stock', s.attendant)).json<Pull['stock']>();
    expect(level[0]).not.toHaveProperty('valueMinor');
    const batches = (await req('GET', `/stock/${p.id}/batches`, s.attendant)).json<
      Pull['batches']
    >();
    expect(batches[0]).not.toHaveProperty('costPerBaseMinor');
    const pulled = await pull(s.attendant);
    expect(pulled.batches[0]).not.toHaveProperty('costPerBaseMinor');
    const ownerLevel = (await req('GET', '/stock', s.owner)).json<Pull['stock']>();
    expect(ownerLevel[0]?.valueMinor).toBe(1000);
  });
});

describe('suspect events are flagged, never changed', () => {
  it('flags an event more than 24 hours in the future as clock_suspect', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10)]);
    const future = sale(p, 1, hoursFromNow(30));
    const near = sale(p, 1, hoursFromNow(2));
    expect((await push(s.owner, [future, near])).accepted).toHaveLength(2);
    const f = await flags(s.owner, 'open');
    expect(f.map((x) => [x.kind, x.eventId])).toEqual([['clock_suspect', future.id]]);
    const stored = await ownerQuery<{ occurred_at: Date }>(
      'SELECT occurred_at FROM stock_event WHERE id = $1',
      [future.id],
    );
    expect(stored[0]?.occurred_at.toISOString()).toBe(future.occurredAt);
  });

  it("flags a unit that is not the product's and a base quantity that does not add up", async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 20)]);
    const foreignUnit = { ...sale(p, 1), payload: { ...sale(p, 1).payload, unitId: randomUUID() } };
    const badMath = {
      ...sale(p, 1),
      payload: { unitId: p.cup, qty: 4, qtyBase: 2, unitPriceMinor: 100, totalMinor: 400 },
    };
    const goodMath = {
      ...sale(p, 1),
      payload: { unitId: p.cup, qty: 4, qtyBase: 1, unitPriceMinor: 100, totalMinor: 400 },
    };
    const res = await push(s.owner, [foreignUnit, badMath, goodMath]);
    expect(res.accepted).toHaveLength(3);
    const f = (await flags(s.owner, 'open')).filter((x) => x.kind === 'unit_mismatch');
    expect(f.map((x) => x.eventId).sort()).toEqual([foreignUnit.id, badMath.id].sort());
  });
});

describe('conflict listing and resolution', () => {
  it('lists newest first and filters by status; rejects a bad status', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [sale(p, 1)]);
    expect((await flags(s.owner)).length).toBe(1);
    expect((await flags(s.owner, 'resolved')).length).toBe(0);
    expect((await req('GET', '/sync/conflicts?status=bogus', s.owner)).statusCode).toBe(400);
    expect((await flags(s.attendant, 'open')).length).toBe(1);
  });

  it('resolves once; the same decision again is a no-op, a different one is 409', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const s1 = sale(p, 2);
    await push(s.owner, [s1]);
    const [flag] = await flags(s.owner, 'open');
    const url = `/sync/conflicts/${flag?.id}/resolve`;
    const first = await req('POST', url, s.owner, { action: 'accept' });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<Flag>().resolution).toBe('accepted');
    const eventsBefore = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE business_id = $1',
      [s.businessId],
    );
    const same = await req('POST', url, s.owner, { action: 'accept' });
    expect(same.statusCode).toBe(200);
    const different = await req('POST', url, s.owner, { action: 'void' });
    expect(different.statusCode).toBe(409);
    expect(different.json<{ code: string }>().code).toBe('conflict');
    const eventsAfter = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE business_id = $1',
      [s.businessId],
    );
    expect(eventsAfter).toEqual(eventsBefore);
  });

  it('voids the sale and adjusts the count by appending events', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const s1 = sale(p, 2);
    await push(s.owner, [s1]);
    const [flag] = await flags(s.owner, 'open');
    const voided = await req('POST', `/sync/conflicts/${flag?.id}/resolve`, s.owner, {
      action: 'void',
    });
    expect(voided.statusCode, voided.body).toBe(200);
    expect(voided.json<Flag>().resolution).toBe('voided');
    const levels = (await req('GET', '/stock', s.owner)).json<Pull['stock']>();
    expect(levels.find((l) => l.productId === p.id)?.qtyOnHandBase).toBe(0);
    const rows = await ownerQuery<{ type: string }>(
      'SELECT type FROM stock_event WHERE business_id = $1 ORDER BY seq',
      [s.businessId],
    );
    expect(rows.map((r) => r.type)).toEqual(['sale', 'sale_void']);

    const q = await product(s.owner, 'Beans');
    // dated by the application's clock, not the machine's: tests run for longer than 30 seconds
    await push(s.owner, [sale(q, 1, new Date(api.clock.now().getTime() - 30_000).toISOString())]);
    const next = (await flags(s.owner, 'open'))[0];
    const adjusted = await req('POST', `/sync/conflicts/${next?.id}/resolve`, s.owner, {
      action: 'adjust',
      qtyBase: 7,
    });
    expect(adjusted.statusCode, adjusted.body).toBe(200);
    const after = (await req('GET', '/stock', s.owner)).json<Pull['stock']>();
    expect(after.find((l) => l.productId === q.id)?.qtyOnHandBase).toBe(7);
  });

  it('needs stock.adjust and a real flag', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [sale(p, 1)]);
    const [flag] = await flags(s.owner, 'open');
    const a = await req('POST', `/sync/conflicts/${flag?.id}/resolve`, s.attendant, {
      action: 'accept',
    });
    expect(a.statusCode).toBe(403);
    const missing = await req('POST', `/sync/conflicts/${randomUUID()}/resolve`, s.owner, {
      action: 'accept',
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('pull synchronisation', () => {
  it('returns a full snapshot without since, and nothing new when nothing changed', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5)]);
    const full = await pull(s.owner);
    expect(full.full).toBe(true);
    expect(full.products.map((x) => x.id)).toEqual([p.id]);
    const none = await pull(s.owner, full.changeCursor);
    expect(none.full).toBe(false);
    expect(none.products).toEqual([]);
    expect(none.suppliers).toEqual([]);
    expect(none.conflicts).toEqual([]);
    // stock and batches are always complete
    expect(none.stock).toHaveLength(1);
    expect(none.batches).toHaveLength(1);
    expect(BigInt(none.changeCursor)).toBeGreaterThanOrEqual(BigInt(full.changeCursor));
  });

  it('returns only products, units, suppliers, orders and flags that changed', async () => {
    const s = await shop();
    const a = await product(s.owner, 'Garri');
    const b = await product(s.owner, 'Beans');
    const base = await pull(s.owner);

    // edit one product
    expect(
      (await req('PATCH', `/products/${a.id}`, s.owner, { name: 'Garri Ijebu' })).statusCode,
    ).toBe(204);
    const d1 = await pull(s.owner, base.changeCursor);
    expect(d1.full).toBe(false);
    expect(d1.products.map((x) => x.id)).toEqual([a.id]);
    expect(d1.products[0]?.units).toHaveLength(2);

    // change a unit of the other one: its product comes back
    const units = [
      { id: b.kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
      {
        id: b.cup,
        name: 'cup',
        factor: 0.25,
        isBase: false,
        isDefaultSale: false,
        allowFraction: false,
        sellPriceMinor: 700,
      },
    ];
    expect((await req('PUT', `/products/${b.id}/units`, s.owner, units)).statusCode).toBe(204);
    const d2 = await pull(s.owner, d1.changeCursor);
    expect(d2.products.map((x) => x.id)).toEqual([b.id]);

    // a supplier and a flag
    const supplierId = randomUUID();
    expect(
      (
        await req('PUT', `/suppliers/${supplierId}`, s.owner, {
          id: supplierId,
          name: 'Mama Ade',
          leadTimeDays: 2,
        })
      ).statusCode,
    ).toBeLessThan(300);
    await push(s.owner, [sale(a, 1)]);
    const d3 = await pull(s.owner, d2.changeCursor);
    expect(d3.suppliers.map((x) => x.id)).toEqual([supplierId]);
    expect(d3.conflicts.map((x) => x.kind)).toEqual(['negative_stock']);
    expect(d3.products).toEqual([]);

    // a delta from the start is the same as a full pull
    const fromZero = await pull(s.owner, '0');
    expect(fromZero.full).toBe(true);
    expect(fromZero.products.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("delivers an archived product as a tombstone, and a renamed category's products", async () => {
    const s = await shop();
    const cat = await req('POST', '/categories', s.owner, { name: 'Grains' });
    expect(cat.statusCode, cat.body).toBeLessThan(300);
    const catId = cat.json<{ id: string }>().id;
    const p = await product(s.owner, 'Rice', 'Grains');
    const other = await product(s.owner, 'Salt', '');
    const base = await pull(s.owner);

    expect(
      (await req('PATCH', `/categories/${catId}`, s.owner, { name: 'Cereals' })).statusCode,
    ).toBeLessThan(300);
    const renamed = await pull(s.owner, base.changeCursor);
    expect(renamed.products.map((x) => [x.id, x.category])).toEqual([[p.id, 'Cereals']]);

    expect((await req('DELETE', `/products/${other.id}`, s.owner)).statusCode).toBe(204);
    const gone = await pull(s.owner, renamed.changeCursor);
    expect(gone.products.map((x) => x.id)).toEqual([other.id]);
    expect(gone.products[0]?.deletedAt).toBeTruthy();
  });

  it('validates since, keeps the old numeric cursor, and hides cost from attendants', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5)]);
    for (const bad of ['-1', 'abc', '1.5', '12345678901234567890']) {
      expect((await req('GET', `/sync/pull?since=${bad}`, s.owner)).statusCode, bad).toBe(400);
    }
    expect((await req('GET', '/sync/pull?foo=1', s.owner)).statusCode).toBe(400);
    const a = await pull(s.owner);
    expect(a.cursor).toBe('1');
    await push(s.owner, [stockIn(p, 5)]);
    expect((await pull(s.owner)).cursor).toBe('2');
    const att = await pull(s.attendant, a.changeCursor);
    expect(JSON.stringify(att)).not.toContain('costPerBaseMinor');
    expect(JSON.stringify(att)).not.toContain('valueMinor');
  });

  it('never skips a change that commits after the cursor was read', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const first = await pull(s.owner);
    // pulls and edits interleaved: every edit shows up in exactly the next pull at or after it
    let cursor = first.changeCursor;
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      await req('PATCH', `/products/${p.id}`, s.owner, { name: `Garri ${i}` });
      const d = await pull(s.owner, cursor);
      expect(d.products.map((x) => x.name)).toEqual([`Garri ${i}`]);
      seen.add(d.changeCursor);
      cursor = d.changeCursor;
    }
    expect(seen.size).toBe(5);
  });
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const countEv = (p: Prod, counted: number, at: string) => ({
  id: randomUUID(),
  type: 'count',
  productId: p.id,
  occurredAt: at,
  payload: {
    countSessionId: `session-${randomUUID()}`,
    expectedBase: 0,
    countedBase: counted,
    unitId: p.kg,
    countedQty: counted,
  },
});
const voidEv = (p: Prod, saleId: string, at: string) => ({
  id: randomUUID(),
  type: 'sale_void',
  productId: p.id,
  occurredAt: at,
  payload: { saleEventId: saleId },
});
const onHand = async (token: string, p: Prod) =>
  (await req('GET', '/stock', token)).json<Pull['stock']>().find((l) => l.productId === p.id)
    ?.qtyOnHandBase;

describe('a void always reverses its sale (D-057), whatever the device clocks say', () => {
  it('reverses a sale when the void is dated before it', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const sold = sale(p, 3, hoursAgo(1));
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5)), sold]);
    expect(await onHand(s.owner, p)).toBe(7);
    const v = voidEv(p, sold.id, hoursAgo(2)); // dated 1 h before the sale it undoes
    expect((await push(s.owner, [v])).accepted).toEqual([v.id]);
    expect(await onHand(s.owner, p)).toBe(10);
  });

  it("reverses an attendant's own sale when the void is dated before it", async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5))]);
    const sold = sale(p, 4, hoursAgo(1));
    expect((await push(s.attendant, [sold])).accepted).toEqual([sold.id]);
    const v = voidEv(p, sold.id, hoursAgo(1.2));
    expect((await push(s.attendant, [v])).accepted).toEqual([v.id]);
    expect(await onHand(s.owner, p)).toBe(10);
  });

  it('reverses a future-dated sale (flagged clock_suspect) with a void dated now', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const sold = sale(p, 3, hoursFromNow(30));
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(2)), sold]);
    expect((await flags(s.owner, 'open')).map((f) => f.kind)).toContain('clock_suspect');
    await push(s.owner, [voidEv(p, sold.id, new Date().toISOString())]);
    expect(await onHand(s.owner, p)).toBe(10);
  });

  it('reverses the sale when the void has exactly the same time, for either id order', async () => {
    const s = await shop();
    for (let i = 0; i < 8; i++) {
      const p = await product(s.owner, `Item ${i}`);
      const when = hoursAgo(1);
      const sold = sale(p, 2, when);
      await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5)), sold]);
      await push(s.owner, [voidEv(p, sold.id, when)]);
      expect(await onHand(s.owner, p), `item ${i}`).toBe(10);
    }
  });

  it('gives the same stock whatever order the sale, the void and the stock-in arrive in', async () => {
    const run = async (order: number[]) => {
      const s = await shop();
      const p = await product(s.owner);
      const sold = sale(p, 3, hoursAgo(1));
      const ev = [stockIn(p, 10, {}, hoursAgo(5)), sold, voidEv(p, sold.id, hoursAgo(2))];
      // a void can only be accepted after its sale, so the sale always goes first
      for (const i of order) await push(s.owner, [ev[i]]);
      return onHand(s.owner, p);
    };
    expect(await run([0, 1, 2])).toBe(10);
    expect(await run([1, 2, 0])).toBe(10);
    expect(await run([1, 0, 2])).toBe(10);
  });
});

describe('events dated before an already-stored count are applied and flagged out_of_order (D-057)', () => {
  it('flags a late sale, still applies it, and a later count absorbs it', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5)), countEv(p, 10, hoursAgo(1))]);
    expect(await flags(s.owner, 'open')).toEqual([]);
    const late = sale(p, 3, hoursAgo(3));
    expect((await push(s.owner, [late])).accepted).toEqual([late.id]);
    const open = await flags(s.owner, 'open');
    expect(open.map((f) => [f.kind, f.eventId])).toEqual([['out_of_order', late.id]]);
    expect(await onHand(s.owner, p)).toBe(10); // the 18:00-style count already included the sale
    const stored = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE id = $1',
      [late.id],
    );
    expect(stored[0]?.n).toBe('1');
  });

  it('does not flag an event dated after the count, a count, or another product', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const q = await product(s.owner, 'Beans');
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5)), countEv(p, 10, hoursAgo(2))]);
    await push(s.owner, [
      sale(p, 1, hoursAgo(1)), // after the count
      countEv(p, 9, hoursAgo(3)), // a count itself is never flagged
      stockIn(q, 5, {}, hoursAgo(4)), // another product has no count
    ]);
    expect((await flags(s.owner, 'open')).filter((f) => f.kind === 'out_of_order')).toEqual([]);
  });

  it('compares with the order the server stored them in: count first flags, sale first does not', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const q = await product(s.owner, 'Beans');
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(6)), stockIn(q, 10, {}, hoursAgo(6))]);
    const lateP = sale(p, 1, hoursAgo(4));
    const lateQ = sale(q, 1, hoursAgo(4));
    await push(s.owner, [countEv(p, 9, hoursAgo(1)), lateP]); // count stored first
    await push(s.owner, [lateQ, countEv(q, 9, hoursAgo(1))]); // sale stored first
    const f = (await flags(s.owner, 'open')).filter((x) => x.kind === 'out_of_order');
    expect(f.map((x) => x.eventId)).toEqual([lateP.id]);
  });

  it('raises the flag once, shows it in a delta pull, and lets a manager resolve it', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, {}, hoursAgo(5)), countEv(p, 10, hoursAgo(1))]);
    const before = await pull(s.owner);
    const late = sale(p, 2, hoursAgo(3));
    await push(s.owner, [late]);
    await push(s.owner, [late]); // the same batch again is a duplicate, not a second flag
    const delta = await pull(s.owner, before.changeCursor);
    const mine = delta.conflicts.filter((c) => c.kind === 'out_of_order');
    expect(mine).toHaveLength(1);
    const res = await req('POST', `/sync/conflicts/${mine[0]?.id}/resolve`, s.manager, {
      action: 'accept',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<Flag>().resolution).toBe('accepted');
    expect(await flags(s.owner, 'open')).toEqual([]);
  });
});

describe('concurrency and sequence assignment', () => {
  it('gives concurrent different batches unique, gap-free sequence numbers', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const batches = Array.from({ length: 6 }, () => Array.from({ length: 5 }, () => stockIn(p, 1)));
    const results = await Promise.all(
      batches.map((b) => req('POST', '/sync/events', s.owner, { events: b })),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(200);
    expect(results.reduce((n, r) => n + r.json<Push>().accepted.length, 0)).toBe(30);
    const rows = await ownerQuery<{ seq: string }>(
      'SELECT seq FROM stock_event WHERE business_id = $1 ORDER BY seq',
      [s.businessId],
    );
    expect(rows.map((r) => Number(r.seq))).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    const state = await ownerQuery<{ last_seq: string }>(
      'SELECT last_seq FROM sync_state WHERE business_id = $1',
      [s.businessId],
    );
    expect(state[0]?.last_seq).toBe('30');
    expect((await pull(s.owner)).cursor).toBe('30');
  });

  it('does not use up a sequence number for a rejected event', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const good1 = stockIn(p, 1);
    const ghost = { ...stockIn(p, 1), productId: randomUUID() };
    const good2 = stockIn(p, 1);
    const res = await push(s.owner, [good1, ghost, good2]);
    expect(res.accepted).toEqual([good1.id, good2.id]);
    const rows = await ownerQuery<{ id: string; seq: string }>(
      'SELECT id, seq FROM stock_event WHERE business_id = $1 ORDER BY seq',
      [s.businessId],
    );
    expect(rows.map((r) => [r.id, r.seq])).toEqual([
      [good1.id, '1'],
      [good2.id, '2'],
    ]);
  });

  it('loses no change when pulls run while products are edited and events pushed', async () => {
    const s = await shop();
    const products = [
      await product(s.owner, 'A'),
      await product(s.owner, 'B'),
      await product(s.owner, 'C'),
    ];
    const base = await pull(s.owner);
    const seen = new Map(base.products.map((x) => [x.id, x.name]));
    let cursor = base.changeCursor;
    const flag = { done: false };
    const writer = (async () => {
      for (let round = 0; round < 8; round++) {
        await Promise.all([
          ...products.map((p, i) =>
            req('PATCH', `/products/${p.id}`, s.owner, { name: `Item ${i} v${round}` }),
          ),
          req('POST', '/sync/events', s.owner, { events: [stockIn(products[0] as Prod, 1)] }),
        ]);
      }
      flag.done = true;
    })();
    const apply = (d: Pull) => {
      for (const x of d.products) seen.set(x.id, x.name);
      expect(BigInt(d.changeCursor)).toBeGreaterThanOrEqual(BigInt(cursor));
      cursor = d.changeCursor;
    };
    while (!flag.done) apply(await pull(s.owner, cursor));
    await writer;
    apply(await pull(s.owner, cursor));
    const stored = await ownerQuery<{ id: string; name: string }>(
      'SELECT id, name FROM product WHERE business_id = $1',
      [s.businessId],
    );
    for (const row of stored) expect(seen.get(row.id), row.id).toBe(row.name);
    expect(stored.map((r) => r.name).sort()).toEqual(['Item 0 v7', 'Item 1 v7', 'Item 2 v7']);
  });

  it('never cuts a delta: over 500 changed flags all arrive; the full snapshot keeps its 500 cap', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const base = await pull(s.owner);
    await push(
      s.owner,
      Array.from({ length: 500 }, () => sale(p, 1)),
    );
    await push(
      s.owner,
      Array.from({ length: 5 }, () => sale(p, 1)),
    );
    const delta = await pull(s.owner, base.changeCursor);
    expect(delta.conflicts.filter((c) => c.kind === 'negative_stock')).toHaveLength(505);
    expect((await pull(s.owner)).conflicts).toHaveLength(500);
  });
});

describe('isolation, auditability and the existing contracts', () => {
  it('keeps events and flags inside their business at the database level', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    await push(a.owner, [sale(p, 1)]); // one event and one negative_stock flag
    const counts = async (businessId: string | null) => {
      const c = await api.db.appClient();
      try {
        await c.query('BEGIN');
        if (businessId !== null)
          await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
        const out: Record<string, number> = {};
        for (const t of ['stock_event', 'sync_conflict', 'product', 'unit']) {
          const r = await c.query<{ n: string }>(`SELECT count(*) AS n FROM ${t}`);
          out[t] = Number(r.rows[0]?.n);
        }
        await c.query('ROLLBACK');
        return out;
      } finally {
        await c.end();
      }
    };
    const none = { stock_event: 0, sync_conflict: 0, product: 0, unit: 0 };
    expect(await counts(null)).toEqual(none);
    expect(await counts(b.businessId)).toEqual(none);
    expect(await counts(a.businessId)).toEqual({
      stock_event: 1,
      sync_conflict: 1,
      product: 1,
      unit: 2,
    });
    // another business cannot change or delete the flag either
    const [flag] = await flags(a.owner, 'open');
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [b.businessId]);
      const upd = await c.query(`UPDATE sync_conflict SET status = 'open' WHERE id = $1`, [
        flag?.id,
      ]);
      const del = await c.query(`DELETE FROM sync_conflict WHERE id = $1`, [flag?.id]);
      expect([upd.rowCount, del.rowCount]).toEqual([0, 0]);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    expect((await flags(a.owner, 'open')).length).toBe(1);
  });

  it('audits the first resolution of a flag and keeps the flag', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = sale(p, 2);
    await push(s.owner, [e]);
    const [flag] = await flags(s.owner, 'open');
    const url = `/sync/conflicts/${flag?.id}/resolve`;
    expect((await req('POST', url, s.manager, { action: 'accept' })).statusCode).toBe(200);
    expect((await req('POST', url, s.manager, { action: 'accept' })).statusCode).toBe(200);
    const audit = await ownerQuery<{
      outcome: string;
      actor_user_id: string | null;
      metadata: { conflictId: string; kind: string; resolution: string; eventId: string };
    }>(
      "SELECT outcome, actor_user_id, metadata FROM audit_log WHERE action = 'sync.conflict_resolved' AND business_id = $1",
      [s.businessId],
    );
    expect(audit).toHaveLength(1); // the repeat of the same decision is not a second entry
    expect(audit[0]?.outcome).toBe('success');
    expect(audit[0]?.actor_user_id).toBeTruthy();
    expect(audit[0]?.metadata).toMatchObject({
      conflictId: flag?.id,
      kind: 'negative_stock',
      resolution: 'accepted',
      eventId: e.id,
    });
    const kept = await ownerQuery<{ status: string; resolved_by_user_id: string | null }>(
      'SELECT status, resolved_by_user_id FROM sync_conflict WHERE id = $1',
      [flag?.id],
    );
    expect(kept[0]?.status).toBe('resolved');
    expect(kept[0]?.resolved_by_user_id).toBeTruthy();
    expect((await flags(s.owner, 'resolved')).map((f) => f.eventId)).toEqual([e.id]);
  });

  it('keeps numbers on the PWA sync contract and strings on the new product contract', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5)]);
    const pulled = (await pull(s.owner)) as unknown as {
      products: { reorderLevelBase: unknown; units: { factor: unknown }[] }[];
      stock: { qtyOnHandBase: unknown }[];
      batches: { qtyRemainingBase: unknown }[];
    };
    expect(typeof pulled.products[0]?.reorderLevelBase).toBe('number');
    expect(typeof pulled.products[0]?.units[0]?.factor).toBe('number');
    expect(typeof pulled.stock[0]?.qtyOnHandBase).toBe('number');
    expect(typeof pulled.batches[0]?.qtyRemainingBase).toBe('number');
    const detail = (await req('GET', `/products/${p.id}`, s.owner)).json<{
      reorderLevelBase: unknown;
      units: { factor: unknown }[];
    }>();
    expect(typeof detail.reorderLevelBase).toBe('string');
    expect(detail.units.map((u) => typeof u.factor)).toEqual(['string', 'string']);
  });
});
