import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Session, type Tenant } from '../support/api.js';

/** D-082: purchase-order lines are checked against the catalogue and the status only moves forward. */
let api: Api;
let shop: Shop;
beforeAll(async () => {
  api = await startApi();
  shop = await makeShop();
});
afterAll(async () => {
  await api.close();
});

interface Item {
  productId: string;
  unitId: string;
}
interface Shop {
  t: Tenant;
  manager: Session;
  attendant: Session;
  supplierId: string;
  rice: Item;
  beans: Item;
}
type Status = 'draft' | 'sent' | 'received' | 'cancelled';

async function addProduct(t: Tenant, name: string): Promise<Item> {
  const productId = randomUUID();
  const unitId = randomUUID();
  const res = await api.call('POST', '/products', {
    token: t.owner.accessToken,
    body: {
      id: productId,
      name,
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
async function addSupplier(t: Tenant): Promise<string> {
  const id = randomUUID();
  const res = await api.call('PUT', `/suppliers/${id}`, {
    token: t.owner.accessToken,
    body: { name: `Mile 12 ${id.slice(0, 8)}`, leadTimeDays: 2 },
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(res.statusCode, res.body).toBe(204);
  return id;
}
async function makeShop(): Promise<Shop> {
  const t = await api.register();
  return {
    t,
    manager: await api.addStaff(t.owner.accessToken, 'manager'),
    attendant: await api.addStaff(t.owner.accessToken, 'attendant'),
    supplierId: await addSupplier(t),
    rice: await addProduct(t, 'Rice'),
    beans: await addProduct(t, 'Beans'),
  };
}

const order = (status: Status, extra: Record<string, unknown> = {}) => ({
  supplierId: shop.supplierId,
  status,
  lines: [{ ...shop.rice, qty: 5, expectedCostPerUnitMinor: 120 }],
  ...extra,
});
const save = (id: string, body: object, who: Session = shop.t.owner, key: string = randomUUID()) =>
  api.call('PUT', `/purchase-orders/${id}`, {
    token: who.accessToken,
    body,
    headers: { 'idempotency-key': key },
  });
async function stored(id: string) {
  const c = await api.db.ownerClient();
  try {
    const r = await c.query<{
      status: Status;
      supplier_id: string;
      received_at: Date | null;
      lines: { qty: number }[];
    }>('SELECT status, supplier_id, received_at, lines FROM purchase_order WHERE id = $1', [id]);
    return r.rows[0];
  } finally {
    await c.end();
  }
}
const rule = (res: { json(): unknown }) =>
  (res.json() as { details?: { rule: string }[] }).details?.[0]?.rule;
/** A new order taken to `status` along the allowed path. */
async function orderIn(status: Status): Promise<string> {
  const id = randomUUID();
  const path: Status[] = {
    draft: ['draft'],
    sent: ['sent'],
    received: ['sent', 'received'],
    cancelled: ['draft', 'cancelled'],
  }[status] as Status[];
  for (const s of path) expect((await save(id, order(s))).statusCode).toBe(204);
  return id;
}

describe('status transitions', () => {
  const allowed: Record<Status, Status[]> = {
    draft: ['draft', 'sent', 'cancelled'],
    sent: ['sent', 'received', 'cancelled'],
    received: ['received'],
    cancelled: ['cancelled'],
  };
  const all: Status[] = ['draft', 'sent', 'received', 'cancelled'];

  for (const from of all) {
    for (const to of all) {
      const ok = allowed[from].includes(to);
      it(`${from} -> ${to} is ${ok ? 'accepted' : 'refused'}`, async () => {
        const id = await orderIn(from);
        const res = await save(id, order(to));
        expect(res.statusCode, res.body).toBe(ok ? 204 : 409);
        if (!ok) expect(rule(res)).toBe('invalid_status_transition');
        expect((await stored(id))?.status).toBe(ok ? to : from);
      });
    }
  }

  it('a new order starts only as draft or sent', async () => {
    for (const status of ['received', 'cancelled'] as const) {
      const id = randomUUID();
      const res = await save(id, order(status));
      expect(res.statusCode, res.body).toBe(409);
      expect(await stored(id)).toBeUndefined();
    }
  });

  it('a received or cancelled order cannot be edited, but an identical repeat is accepted', async () => {
    for (const status of ['received', 'cancelled'] as const) {
      const id = await orderIn(status);
      const before = await stored(id);
      const edited = await save(id, order(status, { lines: [{ ...shop.rice, qty: 999 }] }));
      expect(edited.statusCode, edited.body).toBe(409);
      expect(rule(edited)).toBe('order_closed');
      expect((await save(id, order(status))).statusCode).toBe(204);
      expect(await stored(id)).toEqual(before);
    }
  });

  it('records when the order was received, once', async () => {
    const id = await orderIn('received');
    const first = (await stored(id))?.received_at;
    expect(first).toBeInstanceOf(Date);
    await save(id, order('received', { receivedAt: '2030-01-01T00:00:00Z' }));
    expect((await stored(id))?.received_at).toEqual(first);
  });

  it('does not invent a time for an order received before times were recorded', async () => {
    const id = await orderIn('received');
    const c = await api.db.ownerClient();
    try {
      await c.query('UPDATE purchase_order SET received_at = NULL WHERE id = $1', [id]);
    } finally {
      await c.end();
    }
    expect((await save(id, order('received'))).statusCode).toBe(204);
    expect((await stored(id))?.received_at).toBeNull();
  });

  it('keeps the supplier of a sent order, and lets quantities be recorded on receipt', async () => {
    const id = await orderIn('sent');
    const other = await addSupplier(shop.t);
    const moved = await save(id, order('sent', { supplierId: other }));
    expect(moved.statusCode, moved.body).toBe(409);
    expect(rule(moved)).toBe('supplier_fixed');
    const lines = [{ ...shop.rice, qty: 5, receivedQty: 3 }];
    expect((await save(id, order('received', { lines }))).statusCode).toBe(204);
    expect((await stored(id))?.supplier_id).toBe(shop.supplierId);
  });

  it('two different moves at once: one wins, the other is refused', async () => {
    for (let i = 0; i < 5; i++) {
      const id = await orderIn('sent');
      const results = await Promise.all([
        save(id, order('received')),
        save(id, order('cancelled'), shop.manager),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);
      const winner = results[0].statusCode === 204 ? 'received' : 'cancelled';
      expect((await stored(id))?.status).toBe(winner);
    }
  });

  it('replaying the same Idempotency-Key answers as before, even after the order has moved on', async () => {
    const id = randomUUID();
    const key = randomUUID();
    expect((await save(id, order('draft'), shop.t.owner, key)).statusCode).toBe(204);
    expect((await save(id, order('sent'))).statusCode).toBe(204);
    expect((await save(id, order('draft'), shop.t.owner, key)).statusCode).toBe(204);
    expect((await stored(id))?.status).toBe('sent');
  });
});

describe('lines and required fields', () => {
  const refused = async (body: object, expected?: string) => {
    const id = randomUUID();
    const res = await save(id, body);
    expect(res.statusCode, res.body).toBe(400);
    if (expected !== undefined) expect(rule(res)).toBe(expected);
    expect(await stored(id)).toBeUndefined();
  };

  it('refuses missing fields and bad quantities', async () => {
    await refused({ status: 'draft', lines: [] });
    await refused({ supplierId: shop.supplierId, lines: [] });
    await refused({ supplierId: shop.supplierId, status: 'draft' });
    await refused(order('draft', { status: 'open' }));
    for (const line of [
      { ...shop.rice },
      { ...shop.rice, qty: 0 },
      { ...shop.rice, qty: -1 },
      { ...shop.rice, qty: 1.1234567 },
      { ...shop.rice, qty: '5' },
      { ...shop.rice, qty: 1, receivedQty: -1 },
      { ...shop.rice, qty: 1, expectedCostPerUnitMinor: 1.5 },
      { productId: shop.rice.productId, qty: 1 },
    ])
      await refused(order('draft', { lines: [line] }));
  });

  it('needs a line to be sent, but a draft may be empty', async () => {
    await refused(order('sent', { lines: [] }), 'required');
    const id = randomUUID();
    expect((await save(id, order('draft', { lines: [] }))).statusCode).toBe(204);
    expect((await save(id, order('sent', { lines: [] }))).statusCode).toBe(400);
    expect((await stored(id))?.status).toBe('draft');
  });

  it("refuses unknown products, units of another product, repeats and another business's ids", async () => {
    const other = await makeShop();
    await refused(
      order('draft', { lines: [{ productId: randomUUID(), unitId: randomUUID(), qty: 1 }] }),
      'unknown_product',
    );
    await refused(
      order('draft', {
        lines: [{ productId: shop.rice.productId, unitId: shop.beans.unitId, qty: 1 }],
      }),
      'unknown_unit',
    );
    await refused(order('draft', { lines: [{ ...other.rice, qty: 1 }] }), 'unknown_product');
    await refused(
      order('draft', {
        lines: [
          { ...shop.rice, qty: 1 },
          { ...shop.rice, qty: 2 },
        ],
      }),
      'duplicate_line',
    );
    await refused(order('draft', { receivedAt: '2026-01-01T00:00:00Z' }), 'not_received');
    const id = randomUUID();
    const foreignSupplier = await save(id, order('draft', { supplierId: other.supplierId }));
    expect(foreignSupplier.statusCode).toBeGreaterThanOrEqual(400);
    expect(foreignSupplier.statusCode).toBeLessThan(500);
    expect(await stored(id)).toBeUndefined();
  });
});

describe('who may write', () => {
  it('lets a manager, refuses an attendant and an anonymous caller', async () => {
    const id = randomUUID();
    expect((await save(id, order('draft'), shop.attendant)).statusCode).toBe(403);
    expect(
      (await api.call('PUT', `/purchase-orders/${id}`, { body: order('draft') })).statusCode,
    ).toBe(401);
    expect((await save(id, order('draft'), shop.manager)).statusCode).toBe(204);
  });
});
