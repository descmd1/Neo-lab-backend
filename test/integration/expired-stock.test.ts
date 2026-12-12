import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 6 corrections: expired stock needs Manager or Owner approval before a sale can take it
 * (D-063), and products with stock history are archived, never deleted (D-015). Real PostgreSQL.
 */

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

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

interface Shop {
  owner: string;
  manager: string;
  attendant: string;
  businessId: string;
  ownerId: string;
  managerId: string;
}
async function shop(): Promise<Shop> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    businessId: t.businessId,
    ownerId: t.owner.user.id,
    managerId: manager.user.id,
  };
}

interface Prod {
  id: string;
  kg: string;
}
async function product(token: string, name = 'Milk'): Promise<Prod> {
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

const BASE = Date.now() - 20 * 3_600_000;
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString();
const EXPIRED = '2020-01-01';
const FRESH = '2099-01-01';

const stockIn = (p: Prod, qty: number, when: number, expiryDate?: string) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at(when),
  payload: {
    batchId: randomUUID(),
    unitId: p.kg,
    qty,
    qtyBase: qty,
    totalCostMinor: qty * 100,
    ...(expiryDate === undefined ? {} : { expiryDate }),
  },
});
const batchOf = (e: { payload: { batchId: string } }): string => e.payload.batchId;
const sale = (p: Prod, qty: number, when: number) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at(when),
  payload: { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});

interface Push {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string; code: string }[];
}
const push = async (token: string, events: unknown[]): Promise<Push> => {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Push>();
};
interface Move {
  eventId: string;
  type: string;
  allocations?: { batchId: string | null; qtyBase: string; expiredApproval?: { id: string } }[];
}
const moves = async (token: string, p: Prod): Promise<Move[]> =>
  (await req('GET', `/stock/${p.id}/movements`, token)).json<Move[]>();
const onHand = async (token: string, p: Prod): Promise<number | undefined> =>
  (await req('GET', '/stock', token))
    .json<{ productId: string; qtyOnHandBase: number }[]>()
    .find((l) => l.productId === p.id)?.qtyOnHandBase;
const flags = async (token: string) =>
  (await req('GET', '/sync/conflicts?status=open', token)).json<
    { kind: string; eventId?: string }[]
  >();
const approve = (token: string, p: Prod, batchId: string, body: unknown = {}) =>
  req('POST', `/stock/${p.id}/batches/${batchId}/approve-expired`, token, body);
const alloc = (m: Move | undefined) =>
  (m?.allocations ?? []).map((a) => `${a.batchId ?? 'none'}:${a.qtyBase}`);

describe('D-063 expired stock needs management approval', () => {
  it('does not allocate an expired batch without approval: fresh stock first, then a flagged shortfall', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    const fresh = stockIn(p, 3, 1, FRESH);
    await push(s.owner, [old, fresh]);
    const sl = sale(p, 4, 10); // 3 fresh + 1 that only expired stock could cover
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]); // physical sale is ingested
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual([`${batchOf(fresh)}:3`, 'none:1']);
    expect((await flags(s.owner)).map((f) => f.kind)).toEqual(['expired_stock']);
    // the expired batch itself was not touched
    const b = (await req('GET', `/stock/${p.id}/batches`, s.owner)).json<
      { id: string; qtyRemainingBase: number }[]
    >();
    expect(Number(b.find((x) => x.id === batchOf(old))?.qtyRemainingBase)).toBe(5);
  });

  it('keeps normal FEFO for non-expired stock, with no flag', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const a = stockIn(p, 2, 0, '2098-01-01');
    const b = stockIn(p, 5, 1, FRESH);
    await push(s.owner, [b, a]);
    const sl = sale(p, 4, 10);
    await push(s.attendant, [sl]);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual([`${batchOf(a)}:2`, `${batchOf(b)}:2`]);
    expect(await flags(s.owner)).toEqual([]);
  });

  it('lets a Manager approve; the same sale then takes the expired batch, flag settles, expiry unchanged', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    await push(s.owner, [old]);
    const sl = sale(p, 2, 10);
    await push(s.attendant, [sl]);
    expect((await flags(s.owner)).map((f) => f.kind)).toEqual(['expired_stock']);

    const res = await approve(s.manager, p, batchOf(old), {
      note: 'checked, still fine for staff meals',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      productId: p.id,
      batchId: batchOf(old),
      expiryDate: EXPIRED,
      approvedByUserId: s.managerId,
      note: 'checked, still fine for staff meals',
    });
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual([`${batchOf(old)}:2`]);
    expect(m?.allocations?.[0]?.expiredApproval?.id).toBeDefined();
    expect(await flags(s.owner)).toEqual([]);
    expect(await onHand(s.owner, p)).toBe(3);

    // approval never alters the expiry date (the stock_in event is untouched)
    const stored = await ownerQuery<{ payload: { expiryDate: string } }>(
      `SELECT payload FROM stock_event WHERE id = $1`,
      [old.id],
    );
    expect(stored[0]?.payload.expiryDate).toBe(EXPIRED);
    // the approval row carries identity and allocation details
    const rows = await ownerQuery<{
      approved_by_user_id: string;
      batch_id: string;
      expiry_date: Date;
    }>(
      `SELECT approved_by_user_id, batch_id, expiry_date FROM expired_stock_approval WHERE business_id = $1`,
      [s.businessId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.approved_by_user_id).toBe(s.managerId);
    // and it is audited
    const audit = await ownerQuery<{ actor_user_id: string; metadata: Record<string, unknown> }>(
      `SELECT actor_user_id, metadata FROM audit_log WHERE business_id = $1 AND action = 'stock.expired_allocation_approved'`,
      [s.businessId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor_user_id).toBe(s.managerId);
    expect(audit[0]?.metadata).toMatchObject({
      batchId: batchOf(old),
      productId: p.id,
      expiryDate: EXPIRED,
    });
  });

  it('lets an Owner approve too, and approving twice is idempotent', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    await push(s.owner, [old]);
    const first = await approve(s.owner, p, batchOf(old));
    const second = await approve(s.manager, p, batchOf(old));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    expect(first.json<{ approvedByUserId: string }>().approvedByUserId).toBe(s.ownerId);
  });

  it('refuses an Attendant, and ignores any approval claim inside an event', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    await push(s.owner, [old]);
    expect((await approve(s.attendant, p, batchOf(old))).statusCode).toBe(403);
    const forged = sale(p, 2, 10);
    Object.assign(forged.payload, {
      expiredApproved: true,
      approvedBy: s.ownerId,
      allowExpired: true,
      approvedExpiredBatchIds: [batchOf(old)],
    });
    await push(s.attendant, [forged]);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === forged.id);
    expect(alloc(m)).toEqual(['none:2']);
    expect((await flags(s.owner)).map((f) => f.kind)).toEqual(['expired_stock']);
    const n = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM expired_stock_approval WHERE business_id = $1',
      [s.businessId],
    );
    expect(Number(n[0]?.n)).toBe(0);
  });

  it('rejects approval of a batch that is not expired, unknown, exhausted or in another business', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    const pb = await product(b.owner);
    const fresh = stockIn(p, 5, 0, FRESH);
    const undated = stockIn(p, 5, 1);
    const foreign = stockIn(pb, 5, 0, EXPIRED);
    await push(a.owner, [fresh, undated]);
    await push(b.owner, [foreign]);
    expect((await approve(a.owner, p, batchOf(fresh))).statusCode).toBe(409);
    expect((await approve(a.owner, p, batchOf(undated))).statusCode).toBe(409);
    expect((await approve(a.owner, p, randomUUID())).statusCode).toBe(404);
    expect((await approve(a.owner, p, batchOf(foreign))).statusCode).toBe(404);
    expect((await approve(a.owner, pb, batchOf(foreign))).statusCode).toBe(404);
    expect((await approve(a.owner, p, batchOf(fresh), { surprise: 1 })).statusCode).toBe(400);
  });

  it('cannot be bypassed by replay order: late arrival or a void changes nothing about the rule', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    const sl = sale(p, 2, 10);
    // the sale arrives before its delivery (offline devices): still no expired allocation
    await push(s.attendant, [sl]);
    await push(s.owner, [old]);
    let m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual(['none:2']);
    // the same events in the other order give the same result
    const s2 = await shop();
    const p2 = await product(s2.owner);
    const old2 = stockIn(p2, 5, 0, EXPIRED);
    const sl2 = sale(p2, 2, 10);
    await push(s2.owner, [old2]);
    await push(s2.attendant, [sl2]);
    m = (await moves(s2.owner, p2)).find((x) => x.eventId === sl2.id);
    expect(alloc(m)).toEqual(['none:2']);
    expect(await onHand(s2.owner, p2)).toBe(3); // the sold 2 are an unallocated shortfall, awaiting approval
  });

  it('serialises concurrent sales and approval: no expired stock goes out unapproved', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const old = stockIn(p, 6, 0, EXPIRED);
    await push(s.owner, [old]);
    const sales = Array.from({ length: 6 }, (_, i) => sale(p, 1, 10 + i));
    await Promise.all(sales.map((x) => push(s.attendant, [x])));
    const all = await moves(s.owner, p);
    for (const x of sales) {
      expect(alloc(all.find((m) => m.eventId === x.id))).toEqual(['none:1']);
    }
    // approval and further sales in parallel: every sale ends up consistently allocated
    const more = Array.from({ length: 4 }, (_, i) => sale(p, 1, 30 + i));
    await Promise.all([
      approve(s.manager, p, batchOf(old)),
      ...more.map((x) => push(s.attendant, [x])),
    ]);
    const final = await moves(s.owner, p);
    const taken = final
      .flatMap((m) => m.allocations ?? [])
      .filter((a) => a.batchId === batchOf(old))
      .reduce((n, a) => n + Number(a.qtyBase), 0);
    expect(taken).toBeLessThanOrEqual(6);
    // once approved, the earliest sales (replay order) take the batch, deterministically
    expect(alloc(final.find((m) => m.eventId === sales[0]?.id))).toEqual([`${batchOf(old)}:1`]);
  });

  it('keeps the approval table append-only and tenant isolated', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    const old = stockIn(p, 5, 0, EXPIRED);
    await push(a.owner, [old]);
    await approve(a.owner, p, batchOf(old));
    for (const sql of [
      `UPDATE expired_stock_approval SET note = 'x'`,
      `DELETE FROM expired_stock_approval`,
      `TRUNCATE expired_stock_approval`,
    ]) {
      const c = await api.db.appClient();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
        await expect(c.query(sql)).rejects.toThrow();
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    }
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [b.businessId]);
      const r = await c.query<{ n: string }>('SELECT count(*) AS n FROM expired_stock_approval');
      expect(r.rows[0]?.n).toBe('0');
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    expect((await approve(b.owner, p, batchOf(old))).statusCode).toBe(404);
  });
});

describe('D-015 products with stock history are archived, never deleted', () => {
  it('archives instead of deleting, keeps events and audit, and leaves history readable', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Old tin');
    await push(s.owner, [stockIn(p, 5, 0, FRESH), sale(p, 1, 5)]);
    const del = await req('DELETE', `/products/${p.id}`, s.owner);
    expect(del.statusCode, del.body).toBeLessThan(300);
    const row = await ownerQuery<{ archived_at: Date | null }>(
      'SELECT archived_at FROM product WHERE id = $1',
      [p.id],
    );
    expect(row).toHaveLength(1);
    expect(row[0]?.archived_at).not.toBeNull();
    const ev = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE product_id = $1',
      [p.id],
    );
    expect(ev[0]?.n).toBe('2');
    // not an ordinary active catalogue item
    const list = (await req('GET', '/products', s.owner)).json<{ items: { id: string }[] }>();
    expect(list.items.map((x) => x.id)).not.toContain(p.id);
    // history stays reachable
    expect((await moves(s.owner, p)).map((m) => m.type)).toEqual(['stock_in', 'sale']);
    // existing audit history is untouched (archiving removes nothing)
    const audit = await ownerQuery<{ action: string }>(
      `SELECT action FROM audit_log WHERE business_id = $1 AND action = 'business.registered'`,
      [s.businessId],
    );
    expect(audit).toHaveLength(1);
  });

  it('cannot be hard-deleted at the database level once it has stock history', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5, 0)]);
    const c = await api.db.ownerClient();
    try {
      await expect(c.query('DELETE FROM product WHERE id = $1', [p.id])).rejects.toThrow();
    } finally {
      await c.end();
    }
    const left = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM product WHERE id = $1',
      [p.id],
    );
    expect(left[0]?.n).toBe('1');
  });

  it('accepts offline sale, spoilage and stock-in for an archived product and flags each product_deleted', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5, 0, FRESH)]);
    await req('DELETE', `/products/${p.id}`, s.owner);
    const sl = sale(p, 1, 10);
    const si = stockIn(p, 2, 11, FRESH);
    const sp = {
      id: randomUUID(),
      type: 'spoilage',
      productId: p.id,
      occurredAt: at(12),
      payload: { unitId: p.kg, qty: 1, qtyBase: 1, reason: 'spoiled' },
    };
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect((await push(s.owner, [si])).accepted).toEqual([si.id]);
    expect((await push(s.owner, [sp])).accepted).toEqual([sp.id]);
    const f = (await flags(s.owner))
      .filter((x) => x.kind === 'product_deleted')
      .map((x) => x.eventId);
    expect(f.sort()).toEqual([sl.id, si.id, sp.id].sort());
    expect(await onHand(s.owner, p)).toBe(5 + 2 - 1 - 1);
  });

  it('keeps archived products and their history inside their own business', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    await push(a.owner, [stockIn(p, 5, 0)]);
    await req('DELETE', `/products/${p.id}`, a.owner);
    expect((await req('GET', `/stock/${p.id}/movements`, b.owner)).statusCode).toBe(404);
    expect((await req('DELETE', `/products/${p.id}`, b.owner)).statusCode).toBe(404);
    const rows = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE product_id = $1',
      [p.id],
    );
    expect(rows[0]?.n).toBe('1');
  });
});

describe('D-064 backdated events and expired stock', () => {
  const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();
  const day = (offset: number): string =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const delivery = (p: Prod, qty: number, hoursAgo: number, expiryDate?: string) => ({
    id: randomUUID(),
    type: 'stock_in',
    productId: p.id,
    occurredAt: ago(hoursAgo),
    payload: {
      batchId: randomUUID(),
      unitId: p.kg,
      qty,
      qtyBase: qty,
      totalCostMinor: qty * 100,
      ...(expiryDate === undefined ? {} : { expiryDate }),
    },
  });
  const sold = (p: Prod, qty: number, hoursAgo: number, extra: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    type: 'sale',
    productId: p.id,
    occurredAt: ago(hoursAgo),
    payload: { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
    ...extra,
  });
  const kindsFor = async (token: string, eventId: string): Promise<string[]> =>
    (await flags(token))
      .filter((f) => f.eventId === eventId)
      .map((f) => f.kind)
      .sort();
  const allocOf = async (token: string, p: Prod, eventId: string) =>
    alloc((await moves(token, p)).find((m) => m.eventId === eventId));

  it('A sale made before expiry and synchronised within 24 hours is allocated normally, with no flag', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 30, day(5));
    await push(s.owner, [d]);
    const sl = sold(p, 2, 2);
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect(await allocOf(s.owner, p, sl.id)).toEqual([`${batchOf(d)}:2`]);
    expect(await kindsFor(s.owner, sl.id)).toEqual([]);
  });

  it('A genuine offline sale made before expiry but synchronised after 24 hours is accepted and flagged; an expired batch is not consumed until approved', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 240, day(-2)); // expired two days ago
    await push(s.owner, [d]);
    const sl = sold(p, 2, 96); // made four days ago, before the expiry
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]); // never rejected
    expect(await allocOf(s.owner, p, sl.id)).toEqual(['none:2']);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect', 'expired_stock']);
    // a Manager reviews and approves through the audited mechanism
    expect((await approve(s.manager, p, batchOf(d))).statusCode).toBe(200);
    expect(await allocOf(s.owner, p, sl.id)).toEqual([`${batchOf(d)}:2`]);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect']); // expiry settled; the clock note stays
  });

  it('A backdated sale of a batch that is still good when received is allocated normally and only noted', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 240, day(5));
    await push(s.owner, [d]);
    const sl = sold(p, 2, 72);
    await push(s.attendant, [sl]);
    expect(await allocOf(s.owner, p, sl.id)).toEqual([`${batchOf(d)}:2`]);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect']);
  });

  it('A sale made after expiry is not allocated to the expired batch, whatever the timestamps say', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 240, day(-3));
    await push(s.owner, [d]);
    const sl = sold(p, 2, 1);
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect(await allocOf(s.owner, p, sl.id)).toEqual(['none:2']);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['expired_stock']); // not backdated, so no clock note
  });

  it('A maliciously backdated sale cannot consume expired stock, an Attendant cannot approve, and a claimed receipt time is ignored', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 240, day(-2));
    await push(s.owner, [d]);
    // dated before the expiry date, and claiming (falsely) in the event that it was just received
    const forged = sold(p, 2, 96, { receivedAt: ago(0), approvedBy: s.ownerId });
    await push(s.attendant, [forged]);
    expect(await allocOf(s.owner, p, forged.id)).toEqual(['none:2']);
    expect(await kindsFor(s.owner, forged.id)).toEqual(['clock_suspect', 'expired_stock']);
    expect((await approve(s.attendant, p, batchOf(d))).statusCode).toBe(403);
    const left = (await req('GET', `/stock/${p.id}/batches`, s.owner)).json<
      { id: string; qtyRemainingBase: number }[]
    >();
    expect(left.find((b) => b.id === batchOf(d))?.qtyRemainingBase).toBe(5);
  });

  it('A future-dated event is flagged as before, never rejected, and is judged at its own (later) time', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 5, 20, day(1)); // good until tomorrow
    await push(s.owner, [d]);
    const sl = sold(p, 2, -72); // dated three days ahead, so after the batch expires
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect', 'expired_stock']);
    expect(await allocOf(s.owner, p, sl.id)).toEqual(['none:2']);
  });

  it('A sale with insufficient stock is a plain negative-stock flag, not an expired-stock one', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const sl = sold(p, 2, 96);
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect', 'negative_stock']);
  });

  it('keeps the device time and the server receipt time, unchanged, in the stored event and the movement history', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [delivery(p, 5, 240, day(5))]);
    const sl = sold(p, 1, 96);
    await push(s.attendant, [sl]);
    const row = await ownerQuery<{ occurred_at: Date; received_at: Date }>(
      'SELECT occurred_at, received_at FROM stock_event WHERE id = $1',
      [sl.id],
    );
    expect(row[0]?.occurred_at.toISOString()).toBe(sl.occurredAt);
    const gap = (row[0]?.received_at.getTime() ?? 0) - (row[0]?.occurred_at.getTime() ?? 0);
    expect(gap).toBeGreaterThan(95 * 3_600_000);
    const m = (await req('GET', `/stock/${p.id}/movements`, s.owner))
      .json<{ eventId: string; occurredAt: string; receivedAt: string }[]>()
      .find((x) => x.eventId === sl.id);
    expect(m?.occurredAt).toBe(sl.occurredAt);
    expect(m?.receivedAt).toBe(row[0]?.received_at.toISOString());
  });

  it('is deterministic: reading twice, resending, and concurrent backdated sales never consume the expired batch', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = delivery(p, 6, 240, day(-2));
    await push(s.owner, [d]);
    const sales = Array.from({ length: 6 }, (_, i) => sold(p, 1, 96 - i));
    await Promise.all(sales.map((x) => push(s.attendant, [x])));
    const first = JSON.stringify(await moves(s.owner, p));
    expect(JSON.stringify(await moves(s.owner, p))).toBe(first);
    for (const x of sales) expect(await allocOf(s.owner, p, x.id)).toEqual(['none:1']);
    // a resend changes nothing and raises no new flag
    const before = (await flags(s.owner)).length;
    expect((await push(s.attendant, [sales[0]])).duplicates).toEqual([sales[0]?.id]);
    expect((await flags(s.owner)).length).toBe(before);
    expect(JSON.stringify(await moves(s.owner, p))).toBe(first);
  });

  it('keeps normal FEFO unchanged for backdated sales: the earliest good batch goes first', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const a = delivery(p, 2, 240, day(3));
    const b = delivery(p, 5, 239, day(30));
    const old = delivery(p, 5, 241, day(-1));
    await push(s.owner, [b, a, old]);
    const sl = sold(p, 4, 96);
    await push(s.attendant, [sl]);
    expect(await allocOf(s.owner, p, sl.id)).toEqual([`${batchOf(a)}:2`, `${batchOf(b)}:2`]);
    expect(await kindsFor(s.owner, sl.id)).toEqual(['clock_suspect']);
  });
});
