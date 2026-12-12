import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 6: stock-in, adjustments, spoilage, FEFO and counts, all through the real ingestion
 * pipeline and a real PostgreSQL (no mocks). Quantities in the new read contracts are decimal
 * strings (D-053); the sync pull keeps its numbers.
 */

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
  eventId?: string;
  status: string;
}
interface Move {
  eventId: string;
  type: string;
  seq: string;
  userId: string;
  deltaBase: string;
  reason?: string;
  note?: string;
  batchId?: string;
  voided?: boolean;
  expectedBase?: string;
  countedBase?: string;
  reportedExpectedBase?: string;
  outOfOrder?: boolean;
  allocations?: { batchId: string | null; qtyBase: string; costPerBaseMinor?: number }[];
}
interface Variance {
  eventId: string;
  productId: string;
  countedBase: string;
  expectedBase: string;
  reportedExpectedBase: string;
  varianceBase: string;
  outOfOrder: boolean;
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

interface Shop {
  owner: string;
  manager: string;
  attendant: string;
  businessId: string;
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
  };
}

interface Prod {
  id: string;
  kg: string;
  cup: string;
}
async function product(token: string, name = 'Garri'): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const cup = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name,
    category: '',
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

/** Minutes after a fixed point 20 hours ago, so tests can place events exactly. */
const BASE = Date.now() - 20 * 3_600_000;
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString();

const stockIn = (
  p: Prod,
  qty: number,
  when: number,
  extra: Record<string, unknown> = {},
  cost = qty * 100,
) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at(when),
  payload: {
    batchId: randomUUID(),
    unitId: p.kg,
    qty,
    qtyBase: qty,
    totalCostMinor: cost,
    ...extra,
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
const spoil = (p: Prod, qty: number, when: number, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  type: 'spoilage',
  productId: p.id,
  occurredAt: at(when),
  payload: { unitId: p.kg, qty, qtyBase: qty, reason: 'spoiled', ...extra },
});
const adjust = (p: Prod, delta: number, when: number, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  type: 'adjustment',
  productId: p.id,
  occurredAt: at(when),
  payload: { qtyBaseDelta: delta, reason: 'correction', ...extra },
});
const count = (p: Prod, counted: number, when: number, session = 'session-1', reported = 0) => ({
  id: randomUUID(),
  type: 'count',
  productId: p.id,
  occurredAt: at(when),
  payload: {
    countSessionId: session,
    expectedBase: reported,
    countedBase: counted,
    unitId: p.kg,
    countedQty: counted,
  },
});

const push = async (token: string, events: unknown[]): Promise<Push> => {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Push>();
};
const moves = async (token: string, p: Prod): Promise<Move[]> => {
  const res = await req('GET', `/stock/${p.id}/movements`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Move[]>();
};
const onHand = async (token: string, p: Prod): Promise<number | undefined> =>
  (await req('GET', '/stock', token))
    .json<{ productId: string; qtyOnHandBase: number }[]>()
    .find((l) => l.productId === p.id)?.qtyOnHandBase;
const flags = async (token: string): Promise<Flag[]> =>
  (await req('GET', '/sync/conflicts?status=open', token)).json<Flag[]>();
const alloc = (m: Move | undefined) =>
  (m?.allocations ?? []).map((a) => `${a.batchId ?? 'none'}:${a.qtyBase}`);
const sup = async (token: string): Promise<string> => {
  const id = randomUUID();
  const res = await req('PUT', `/suppliers/${id}`, token, {
    id,
    name: 'Mama Ngozi',
    leadTimeDays: 2,
  });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return id;
};

describe('A. stock-in through the ingestion pipeline', () => {
  it('records a delivery with batch, expiry, supplier, unit snapshot, actor and time', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const supplierId = await sup(s.owner);
    const e = stockIn(p, 12, 0, { expiryDate: '2031-03-01', supplierId });
    expect((await push(s.manager, [e])).accepted).toEqual([e.id]);
    const [m] = await moves(s.owner, p);
    expect(m).toMatchObject({
      eventId: e.id,
      type: 'stock_in',
      deltaBase: '12',
      batchId: batchOf(e),
    });
    const stored = await ownerQuery<{ user_id: string; device_id: string; payload: unknown }>(
      'SELECT user_id, device_id, payload FROM stock_event WHERE id = $1',
      [e.id],
    );
    expect(stored[0]?.user_id).toBeTruthy();
    expect(stored[0]?.device_id).toBeTruthy();
    expect(stored[0]?.payload).toMatchObject({
      unitId: p.kg,
      qty: 12,
      qtyBase: 12,
      expiryDate: '2031-03-01',
      supplierId,
    });
    expect(await onHand(s.owner, p)).toBe(12);
  });

  it('keeps the conversion snapshot of the event when the unit is later added to (D-053)', async () => {
    const s = await shop();
    const p = await product(s.owner);
    // 4 cups at 0.25 kg per cup = 1 kg, recorded with the cup unit
    const e = stockIn(p, 4, 0, { unitId: p.cup, qtyBase: 1 });
    expect((await push(s.owner, [e])).accepted).toEqual([e.id]);
    expect(await flagKinds(s.owner)).toEqual([]);
    const res = await req('PUT', `/products/${p.id}/units`, s.owner, [
      { id: p.kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
      {
        id: p.cup,
        name: 'cup',
        factor: 0.3,
        isBase: false,
        isDefaultSale: false,
        allowFraction: false,
      },
    ]);
    expect(res.statusCode, res.body).toBe(409); // a used unit's factor cannot change
    const stored = await ownerQuery<{ payload: { qty: number; qtyBase: number } }>(
      'SELECT payload FROM stock_event WHERE id = $1',
      [e.id],
    );
    expect(stored[0]?.payload).toMatchObject({ qty: 4, qtyBase: 1 });
    expect(await onHand(s.owner, p)).toBe(1);
  });

  it('refuses the same id twice, flags a base quantity that disagrees with the unit factor', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = stockIn(p, 4, 0, { unitId: p.cup, qtyBase: 3 }); // 4 x 0.25 is 1, not 3
    await push(s.owner, [e]);
    expect(await flagKinds(s.owner)).toEqual(['unit_mismatch']);
    const clash = { ...e, payload: { ...e.payload, qty: 5 } };
    const r = await push(s.owner, [clash]);
    expect(r.rejected.map((x) => x.code)).toEqual(['idempotency_conflict']);
  });

  it('is idempotent: a retried delivery adds no stock and no second batch', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const e = stockIn(p, 5, 0);
    await push(s.owner, [e]);
    const again = await push(s.owner, [e, e]);
    expect(again.accepted).toEqual([]);
    expect(again.duplicates).toEqual([e.id, e.id]);
    expect(await onHand(s.owner, p)).toBe(5);
    expect(await moves(s.owner, p)).toHaveLength(1);
  });

  it('refuses a second delivery that reuses a batch id', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const first = stockIn(p, 5, 0);
    const second = stockIn(p, 3, 1, { batchId: batchOf(first) });
    const r = await push(s.owner, [first]);
    expect(r.accepted).toEqual([first.id]);
    expect((await push(s.owner, [second])).rejected.map((x) => x.code)).toEqual([
      'duplicate_batch',
    ]);
    const shared = randomUUID();
    const r2 = await push(s.owner, [
      stockIn(p, 1, 2, { batchId: shared }),
      stockIn(p, 1, 3, { batchId: shared }),
    ]);
    expect(r2.accepted).toHaveLength(1);
    expect(r2.rejected.map((x) => x.code)).toEqual(['duplicate_batch']);
  });

  it('refuses a supplier or purchase order of another business, and unknown ones', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    const otherSupplier = await sup(b.owner);
    const r1 = await push(a.owner, [stockIn(p, 1, 0, { supplierId: otherSupplier })]);
    expect(r1.rejected.map((x) => x.code)).toEqual(['unknown_supplier']);
    const r2 = await push(a.owner, [stockIn(p, 1, 1, { purchaseOrderId: randomUUID() })]);
    expect(r2.rejected.map((x) => x.code)).toEqual(['unknown_purchase_order']);
    const own = await sup(a.owner);
    expect((await push(a.owner, [stockIn(p, 1, 2, { supplierId: own })])).accepted).toHaveLength(1);
    expect(
      await ownerQuery('SELECT 1 FROM stock_event WHERE business_id = $1', [a.businessId]),
    ).toHaveLength(1);
  });

  it('refuses a product of another business and attendants recording deliveries', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await product(a.owner);
    const pb = await product(b.owner);
    expect((await push(a.owner, [stockIn(pb, 1, 0)])).rejected.map((x) => x.code)).toEqual([
      'unknown_product',
    ]);
    expect((await push(a.attendant, [stockIn(pa, 1, 0)])).rejected.map((x) => x.code)).toEqual([
      'forbidden',
    ]);
    expect(await ownerQuery('SELECT 1 FROM stock_event')).toBeDefined();
    expect(
      await ownerQuery('SELECT 1 FROM stock_event WHERE business_id = $1', [b.businessId]),
    ).toHaveLength(0);
  });

  it('enforces at most 6 decimal places, but accepts float noise from qty x factor', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const tooPrecise = stockIn(p, 1.1234567, 0);
    const r = await push(s.owner, [tooPrecise]);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]?.code).toBe('bad_payload');
    expect(r.rejected[0]?.message).toContain('6 decimal places');
    const six = stockIn(p, 0.123456, 1, {}, 12);
    const noisy = stockIn(p, 3, 2, { unitId: p.cup, qty: 3 * 0.1, qtyBase: 3 * 0.1 * 0.25 });
    const ok = await push(s.owner, [six, noisy]);
    expect(ok.accepted).toEqual([six.id, noisy.id]);
    const zero = await push(s.owner, [stockIn(p, 0, 3), stockIn(p, -2, 4)]);
    expect(zero.rejected).toHaveLength(2);
  });

  it('rolls the whole request back when the database refuses it, using no sequence number', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await product(a.owner);
    const pb = await product(b.owner);
    const theirs = stockIn(pb, 2, 0);
    await push(b.owner, [theirs]);
    const good = stockIn(pa, 4, 1);
    // the second event reuses another business's event id: the table's primary key refuses it
    const res = await req('POST', '/sync/events', a.owner, {
      events: [good, { ...stockIn(pa, 2, 2), id: theirs.id }],
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      await ownerQuery('SELECT 1 FROM stock_event WHERE business_id = $1', [a.businessId]),
    ).toHaveLength(0);
    const st = await ownerQuery<{ last_seq: string }>(
      'SELECT last_seq FROM sync_state WHERE business_id = $1',
      [a.businessId],
    );
    expect(st[0]?.last_seq).toBe('0');
    expect(await onHand(a.owner, pa)).toBe(0);
    // and the same good event goes through afterwards
    expect((await push(a.owner, [good])).accepted).toEqual([good.id]);
  });
});

const flagKinds = async (token: string): Promise<string[]> =>
  (await flags(token)).map((f) => f.kind).sort();

describe('B. adjustments', () => {
  it('requires a reason, and a note of 3+ characters for "other"', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const noReason = adjust(p, 1, 0);
    delete (noReason.payload as Record<string, unknown>).reason;
    const badReason = adjust(p, 1, 1, { reason: 'because' });
    const otherNoNote = adjust(p, 1, 2, { reason: 'other' });
    const otherShort = adjust(p, 1, 3, { reason: 'other', note: ' x ' });
    const otherNote = adjust(p, 1, 4, { reason: 'other', note: 'recount of the top shelf' });
    const zero = adjust(p, 0, 5);
    const r = await push(s.owner, [noReason, badReason, otherNoNote, otherShort, otherNote, zero]);
    expect(r.accepted).toEqual([otherNote.id]);
    expect(r.rejected).toHaveLength(5);
    expect(r.rejected.every((x) => x.code === 'bad_payload')).toBe(true);
    expect(await onHand(s.owner, p)).toBe(1);
  });

  it('records actor, time, reason, note and signed quantity, and keeps corrections as new events', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0)]);
    const up = adjust(p, 2.5, 5, { reason: 'found', note: 'behind the shelf' });
    const down = adjust(p, -2.5, 6, { reason: 'correction', note: 'that was a miscount' });
    expect((await push(s.manager, [up, down])).accepted).toEqual([up.id, down.id]);
    const ms = await moves(s.owner, p);
    expect(ms.map((m) => [m.type, m.deltaBase])).toEqual([
      ['stock_in', '10'],
      ['adjustment', '2.5'],
      ['adjustment', '-2.5'],
    ]);
    expect(ms[1]).toMatchObject({ reason: 'found', note: 'behind the shelf' });
    expect(ms[1]?.userId).toBeTruthy();
    expect(await onHand(s.owner, p)).toBe(10);
    // history is append-only: nothing can edit or delete the first adjustment
    const c = await api.db.ownerClient();
    try {
      await expect(
        c.query('UPDATE stock_event SET payload = $1 WHERE id = $2', ['{}', up.id]),
      ).rejects.toThrow(/append-only/);
      await expect(c.query('DELETE FROM stock_event WHERE id = $1', [up.id])).rejects.toThrow(
        /append-only/,
      );
    } finally {
      await c.end();
    }
  });

  it('checks the optional unit snapshot against the unit factor and flags a mismatch', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0)]);
    const good = adjust(p, -0.5, 1, { unitId: p.cup, qtyDelta: -2 }); // 2 cups x 0.25
    const bad = adjust(p, -3, 2, { unitId: p.cup, qtyDelta: -2 });
    const foreign = adjust(p, -1, 3, { unitId: randomUUID(), qtyDelta: -1 });
    await push(s.owner, [good, bad, foreign]);
    const f = await flags(s.owner);
    expect(f.map((x) => [x.kind, x.eventId]).sort()).toEqual(
      [
        ['unit_mismatch', bad.id],
        ['unit_mismatch', foreign.id],
      ].sort(),
    );
    expect(await onHand(s.owner, p)).toBe(10 - 0.5 - 3 - 1); // flags, never edits
  });

  it('is idempotent, tenant-scoped, and not available to attendants', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    const pb = await product(b.owner);
    const e = adjust(p, 3, 0);
    await push(a.owner, [e]);
    expect((await push(a.owner, [e])).duplicates).toEqual([e.id]);
    expect(await onHand(a.owner, p)).toBe(3);
    expect((await push(a.attendant, [adjust(p, 1, 1)])).rejected.map((x) => x.code)).toEqual([
      'forbidden',
    ]);
    expect((await push(a.owner, [adjust(pb, 1, 2)])).rejected.map((x) => x.code)).toEqual([
      'unknown_product',
    ]);
    expect(await onHand(b.owner, pb)).toBe(0);
  });
});

describe('C. spoilage, expiry and waste', () => {
  it('removes stock FEFO, keeps type, reason and actor, and hides cost from attendants', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const early = stockIn(p, 4, 0, { expiryDate: '2031-01-10' });
    const late = stockIn(p, 6, 1, { expiryDate: '2031-06-10' });
    await push(s.owner, [late, early]);
    const sp = spoil(p, 5, 10, { reason: 'expired', note: 'past date' });
    expect((await push(s.attendant, [sp])).accepted).toEqual([sp.id]);
    const ownerView = (await moves(s.owner, p)).find((m) => m.eventId === sp.id);
    expect(ownerView).toMatchObject({
      type: 'spoilage',
      reason: 'expired',
      note: 'past date',
      deltaBase: '-5',
    });
    expect(alloc(ownerView)).toEqual([`${batchOf(early)}:4`, `${batchOf(late)}:1`]);
    expect(ownerView?.allocations?.[0]?.costPerBaseMinor).toBe(100);
    const attView = (await moves(s.attendant, p)).find((m) => m.eventId === sp.id);
    expect(alloc(attView)).toEqual(alloc(ownerView));
    expect(JSON.stringify(attView)).not.toMatch(/costPerBaseMinor|valueMinor/);
    expect(await onHand(s.owner, p)).toBe(5);
  });

  it('requires one of the defined reasons', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const noReason = spoil(p, 1, 0);
    delete (noReason.payload as Record<string, unknown>).reason;
    const r = await push(s.owner, [noReason, spoil(p, 1, 1, { reason: 'lost' })]);
    expect(r.rejected.map((x) => x.code)).toEqual(['bad_payload', 'bad_payload']);
    for (const reason of ['expired', 'spoiled', 'damaged', 'pests', 'theft', 'other']) {
      expect((await push(s.owner, [spoil(p, 1, 2, { reason })])).accepted).toHaveLength(1);
    }
  });

  it('takes the loss from a named batch first, then FEFO for the rest', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const a = stockIn(p, 4, 0, { expiryDate: '2031-01-10' });
    const b = stockIn(p, 6, 1, { expiryDate: '2031-06-10' });
    await push(s.owner, [a, b]);
    const named = spoil(p, 8, 10, { batchId: batchOf(b) }); // 6 from b, the other 2 follow FEFO into a
    await push(s.owner, [named]);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === named.id);
    expect(alloc(m)).toEqual([`${batchOf(b)}:6`, `${batchOf(a)}:2`]);
  });

  it('refuses a batch that is unknown, belongs to another product, or to another business', async () => {
    const a = await shop();
    const b = await shop();
    const p1 = await product(a.owner, 'Rice');
    const p2 = await product(a.owner, 'Beans');
    const pb = await product(b.owner, 'Rice');
    const inP1 = stockIn(p1, 5, 0);
    const inB = stockIn(pb, 5, 0);
    await push(a.owner, [inP1]);
    await push(b.owner, [inB]);
    const r = await push(a.owner, [
      spoil(p1, 1, 5, { batchId: randomUUID() }),
      spoil(p2, 1, 6, { batchId: batchOf(inP1) }),
      spoil(p1, 1, 7, { batchId: batchOf(inB) }),
    ]);
    expect(r.rejected.map((x) => x.code)).toEqual([
      'unknown_batch',
      'unknown_batch',
      'unknown_batch',
    ]);
    expect(await onHand(a.owner, p1)).toBe(5);
  });

  it('cannot record the same loss twice, and does not silently delete anything', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 5, 0)]);
    const sp = spoil(p, 2, 5);
    await push(s.owner, [sp]);
    const again = await push(s.owner, [sp]);
    expect(again.duplicates).toEqual([sp.id]);
    expect(await onHand(s.owner, p)).toBe(3);
    const rows = await ownerQuery<{ n: string }>(
      "SELECT count(*) AS n FROM stock_event WHERE business_id = $1 AND type = 'spoilage'",
      [s.businessId],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('records a loss larger than the stock (D-006): the shortfall is kept, a later delivery covers it', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 2, 0)]);
    const big = spoil(p, 5, 5);
    expect((await push(s.owner, [big])).accepted).toEqual([big.id]);
    expect(await onHand(s.owner, p)).toBe(-3);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === big.id);
    expect(alloc(m).pop()).toBe('none:3');
    await push(s.owner, [stockIn(p, 10, 6)]);
    expect(await onHand(s.owner, p)).toBe(7);
  });
});

describe('D. FEFO allocation on persisted batches', () => {
  it('takes the earliest expiry first, regardless of delivery order, and skips exhausted batches', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const mar = stockIn(p, 5, 0, { expiryDate: '2031-03-01' });
    const jan = stockIn(p, 5, 1, { expiryDate: '2031-01-01' });
    const feb = stockIn(p, 5, 2, { expiryDate: '2031-02-01' });
    await push(s.owner, [mar, jan, feb]);
    const s1 = sale(p, 7, 10);
    const s2 = sale(p, 5, 11);
    await push(s.attendant, [s1, s2]);
    const ms = await moves(s.owner, p);
    expect(alloc(ms.find((m) => m.eventId === s1.id))).toEqual([
      `${batchOf(jan)}:5`,
      `${batchOf(feb)}:2`,
    ]);
    // jan is exhausted, so the next sale starts from feb's remaining 3
    expect(alloc(ms.find((m) => m.eventId === s2.id))).toEqual([
      `${batchOf(feb)}:3`,
      `${batchOf(mar)}:2`,
    ]);
    const batches = (await req('GET', `/stock/${p.id}/batches`, s.owner)).json<
      { id: string; qtyRemainingBase: number }[]
    >();
    expect(batches.map((b) => [b.id, b.qtyRemainingBase])).toEqual([[batchOf(mar), 3]]);
  });

  it('puts batches without an expiry date after every dated batch', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const none = stockIn(p, 5, 0); // received first, but no expiry
    const dated = stockIn(p, 5, 1, { expiryDate: '2035-01-01' });
    await push(s.owner, [none, dated]);
    const sl = sale(p, 6, 10);
    await push(s.owner, [sl]);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual([`${batchOf(dated)}:5`, `${batchOf(none)}:1`]);
  });

  it('breaks an expiry tie by received time, then by delivery event id, whatever the arrival order', async () => {
    const run = async (arrival: number[]) => {
      const s = await shop();
      const p = await product(s.owner);
      const same = '2031-05-05';
      const older = stockIn(p, 3, 0, { expiryDate: same });
      const newer = stockIn(p, 3, 5, { expiryDate: same });
      const t1 = stockIn(p, 3, 9, { expiryDate: same });
      const t2 = { ...stockIn(p, 3, 9, { expiryDate: same }), occurredAt: t1.occurredAt };
      const all = [older, newer, t1, t2];
      for (const i of arrival) await push(s.owner, [all[i]]);
      const sl = sale(p, 12, 20);
      await push(s.owner, [sl]);
      const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
      const order = (m?.allocations ?? []).map((a) => a.batchId);
      const tiePair = [t1, t2].sort((x, y) => (x.id < y.id ? -1 : 1)).map(batchOf);
      expect(order).toEqual([batchOf(older), batchOf(newer), ...tiePair]);
      return order.length;
    };
    expect(await run([0, 1, 2, 3])).toBe(4);
    expect(await run([3, 2, 1, 0])).toBe(4);
    expect(await run([2, 0, 3, 1])).toBe(4);
  });

  it('uses stock without a batch only after the batches, and records the unbatched part as "none"', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const d = stockIn(p, 2, 0, { expiryDate: '2031-01-01' });
    await push(s.owner, [d]);
    await push(s.manager, [adjust(p, 3, 1, { reason: 'found', note: 'old stock' })]); // loose, no batch
    const sl = sale(p, 4, 10);
    await push(s.owner, [sl]);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(alloc(m)).toEqual([`${batchOf(d)}:2`, 'none:2']);
    expect(await onHand(s.owner, p)).toBe(1);
  });

  it('keeps D-006: an oversell is recorded and flagged, and unknown cost is not zero', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const noCost = { ...stockIn(p, 2, 0) };
    delete (noCost.payload as Record<string, unknown>).totalCostMinor;
    await push(s.owner, [noCost]);
    const sl = sale(p, 5, 10);
    expect((await push(s.attendant, [sl])).accepted).toEqual([sl.id]);
    expect(await onHand(s.owner, p)).toBe(-3);
    expect(await flagKinds(s.owner)).toEqual(['negative_stock']);
    const m = (await moves(s.owner, p)).find((x) => x.eventId === sl.id);
    expect(m?.allocations?.every((a) => a.costPerBaseMinor === undefined)).toBe(true);
  });

  it('never allocates the same quantity twice under concurrent sales', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const a = stockIn(p, 5, 0, { expiryDate: '2031-01-01' });
    const b = stockIn(p, 5, 1, { expiryDate: '2031-02-01' });
    await push(s.owner, [a, b]);
    const sales = Array.from({ length: 14 }, (_, i) => sale(p, 1, 10 + i));
    const results = await Promise.all(
      sales.map((x, i) =>
        req('POST', '/sync/events', i % 2 === 0 ? s.owner : s.attendant, { events: [x] }),
      ),
    );
    for (const r of results) expect(r.statusCode, r.body).toBe(200);
    const seqs = await ownerQuery<{ seq: string }>(
      'SELECT seq FROM stock_event WHERE business_id = $1 ORDER BY seq',
      [s.businessId],
    );
    expect(seqs.map((r) => Number(r.seq))).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
    const ms = (await moves(s.owner, p)).filter((m) => m.type === 'sale');
    const totals = new Map<string, number>();
    for (const m of ms)
      for (const al of m.allocations ?? [])
        totals.set(
          al.batchId ?? 'none',
          (totals.get(al.batchId ?? 'none') ?? 0) + Number(al.qtyBase),
        );
    expect(totals.get(batchOf(a))).toBe(5);
    expect(totals.get(batchOf(b))).toBe(5);
    expect(totals.get('none')).toBe(4); // the 4 sales beyond the 10 in stock are shortfalls
    expect(await onHand(s.owner, p)).toBe(-4);
    // earliest-expiry batch is used by the earliest sales in replay order
    expect(ms.slice(0, 5).every((m) => m.allocations?.[0]?.batchId === batchOf(a))).toBe(true);
    expect(
      (await flags(s.owner)).filter((f) => f.kind === 'negative_stock').length,
    ).toBeGreaterThan(0);
  });
});

describe('E. physical counts and variance at the replay position', () => {
  it('computes expected stock and variance where the count sits in history', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0), sale(p, 3, 10)]);
    const c = count(p, 6, 20, 'weekly-1', 999); // the device claims it expected 999
    expect((await push(s.manager, [c])).accepted).toEqual([c.id]);
    const res = await req('GET', '/stock/counts/weekly-1/variance', s.owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<Variance[]>()).toEqual([
      expect.objectContaining({
        eventId: c.id,
        productId: p.id,
        countedBase: '6',
        expectedBase: '7',
        reportedExpectedBase: '999',
        varianceBase: '-1',
        outOfOrder: false,
      }),
    ]);
    expect(await onHand(s.owner, p)).toBe(6);
  });

  it('does not double count: movements after a count apply to the counted quantity', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0), count(p, 6, 20), sale(p, 1, 30), spoil(p, 1, 31)]);
    expect(await onHand(s.owner, p)).toBe(4);
    const ms = await moves(s.owner, p);
    expect(ms.map((m) => m.deltaBase)).toEqual(['10', '-4', '-1', '-1']);
  });

  it('re-places a late event before the count, flags it out_of_order, and recomputes the variance', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0), sale(p, 3, 10)]);
    const c = count(p, 6, 20, 'weekly-2');
    await push(s.owner, [c]); // expected 7, variance -1
    const late = sale(p, 2, 15); // made before the count, synced after it
    expect((await push(s.owner, [late])).accepted).toEqual([late.id]);
    const v = (await req('GET', '/stock/counts/weekly-2/variance', s.owner)).json<Variance[]>();
    expect(v[0]).toMatchObject({ expectedBase: '5', varianceBase: '1' });
    expect((await flags(s.owner)).map((f) => [f.kind, f.eventId])).toContainEqual([
      'out_of_order',
      late.id,
    ]);
    const ms = await moves(s.owner, p);
    expect(ms.find((m) => m.eventId === late.id)?.outOfOrder).toBe(true);
    expect(ms.find((m) => m.eventId === c.id)?.outOfOrder).toBeUndefined();
    expect(await onHand(s.owner, p)).toBe(6); // the count still decides on hand
  });

  it('is reproducible: the variance is identical for every arrival order of the same events', async () => {
    const make = (p: Prod) => [
      stockIn(p, 10, 0),
      sale(p, 3, 10),
      adjust(p, 1, 12, { reason: 'found', note: 'shelf' }),
      count(p, 6, 20, 'repro'),
      spoil(p, 1, 25),
    ];
    const seen = new Set<string>();
    for (const order of [
      [0, 1, 2, 3, 4],
      [4, 3, 2, 1, 0],
      [3, 0, 4, 2, 1],
    ]) {
      const s = await shop();
      const p = await product(s.owner);
      const ev = make(p);
      for (const i of order) await push(s.owner, [ev[i]]);
      const v = (await req('GET', '/stock/counts/repro/variance', s.owner)).json<Variance[]>();
      seen.add(`${v[0]?.expectedBase}|${v[0]?.varianceBase}|${await onHand(s.owner, p)}`);
    }
    expect([...seen]).toEqual(['8|-2|5']);
  });

  it('handles repeated and concurrent submissions: one count, one variance', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const q = await product(s.owner, 'Beans');
    await push(s.owner, [stockIn(p, 10, 0), stockIn(q, 10, 0)]);
    const c1 = count(p, 8, 20, 'conc');
    const c2 = count(q, 9, 20, 'conc');
    const results = await Promise.all(
      [c1, c1, c2, c2].map((c) => req('POST', '/sync/events', s.owner, { events: [c] })),
    );
    const bodies = results.map((r) => r.json<Push>());
    expect(bodies.flatMap((b) => b.accepted).sort()).toEqual([c1.id, c2.id].sort());
    expect(bodies.flatMap((b) => b.duplicates).sort()).toEqual([c1.id, c2.id].sort());
    const v = (await req('GET', '/stock/counts/conc/variance', s.owner)).json<Variance[]>();
    expect(v.map((x) => x.varianceBase).sort()).toEqual(['-1', '-2']);
  });

  it('applies two counts of the same product in replay order, each with its own variance', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [
      stockIn(p, 10, 0),
      count(p, 8, 10, 'first'),
      sale(p, 1, 15),
      count(p, 5, 20, 'second'),
    ]);
    const v1 = (await req('GET', '/stock/counts/first/variance', s.owner)).json<Variance[]>();
    const v2 = (await req('GET', '/stock/counts/second/variance', s.owner)).json<Variance[]>();
    expect([v1[0]?.expectedBase, v1[0]?.varianceBase]).toEqual(['10', '-2']);
    expect([v2[0]?.expectedBase, v2[0]?.varianceBase]).toEqual(['7', '-2']);
  });

  it('settles an oversell flag, never rewriting the sale', async () => {
    const s = await shop();
    const p = await product(s.owner);
    const sl = sale(p, 2, 5);
    await push(s.owner, [sl]);
    expect(await flagKinds(s.owner)).toEqual(['negative_stock']);
    await push(s.owner, [count(p, 0, 10)]);
    expect(await flagKinds(s.owner)).toEqual([]);
    const stored = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM stock_event WHERE id = $1',
      [sl.id],
    );
    expect(stored[0]?.n).toBe('1');
    const all = (await req('GET', '/sync/conflicts?status=resolved', s.owner)).json<Flag[]>();
    expect(all.map((f) => f.kind)).toEqual(['negative_stock']);
  });

  it('lets only managers and owners submit counts and read variance; attendants get a restricted history', async () => {
    const s = await shop();
    const p = await product(s.owner);
    await push(s.owner, [stockIn(p, 10, 0), sale(p, 1, 5)]);
    const c = count(p, 7, 20, 'perm');
    expect((await push(s.attendant, [c])).rejected.map((x) => x.code)).toEqual(['forbidden']);
    expect((await push(s.manager, [c])).accepted).toEqual([c.id]);
    // variance: Owner and Manager only, enforced in the backend
    for (const token of [s.owner, s.manager]) {
      expect((await req('GET', '/stock/counts/perm/variance', token)).statusCode).toBe(200);
    }
    const denied = await req('GET', '/stock/counts/perm/variance', s.attendant);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toMatch(/expectedBase|varianceBase|Minor/);
    // movements: management sees everything, the attendant a restricted operational view
    const full = await moves(s.manager, p);
    expect(full.map((m) => m.type)).toEqual(['stock_in', 'sale', 'count']);
    expect(full.find((m) => m.type === 'count')).toMatchObject({
      expectedBase: '9',
      countedBase: '7',
      deltaBase: '-2',
    });
    const mv = await req('GET', `/stock/${p.id}/movements`, s.attendant);
    expect(mv.statusCode).toBe(200);
    expect(mv.body).not.toMatch(
      /Minor|cost|margin|valuation|expectedBase|varianceBase|countedBase|userId|deviceId|seq|note/i,
    );
    const rows = mv.json<Move[]>();
    expect(rows.map((m) => m.type)).toEqual(['stock_in', 'sale']); // no counts, no adjustments
    expect(Object.keys(rows[1]?.allocations?.[0] ?? {}).sort()).toEqual(['batchId', 'qtyBase']);
    expect(rows[1]?.allocations?.[0]?.qtyBase).toBe('1');
  });

  it('keeps counts, movements and batches inside their own business', async () => {
    const a = await shop();
    const b = await shop();
    const p = await product(a.owner);
    await push(a.owner, [stockIn(p, 10, 0), count(p, 7, 20, 'secret')]);
    expect((await req('GET', '/stock/counts/secret/variance', b.owner)).statusCode).toBe(404);
    expect((await req('GET', `/stock/${p.id}/movements`, b.owner)).statusCode).toBe(404);
    expect((await req('GET', `/stock/${p.id}/batches`, b.owner)).statusCode).toBe(404);
    expect((await req('GET', '/stock/counts/missing/variance', a.owner)).statusCode).toBe(404);
    expect((await req('GET', `/stock/${p.id}/movements`, '')).statusCode).toBe(401);
    // at the database level, with the runtime role
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [b.businessId]);
      const r = await c.query<{ n: string }>('SELECT count(*) AS n FROM stock_event');
      expect(r.rows[0]?.n).toBe('0');
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});
