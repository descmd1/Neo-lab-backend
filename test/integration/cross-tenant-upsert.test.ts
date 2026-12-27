import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 9 finding F-1 (regression): PUT /suppliers/:id and PUT /purchase-orders/:id with an id that
 * belongs to ANOTHER business answer 404 (they used to answer 500). Row-level security is what
 * stops the write; these tests prove the other business's rows are untouched, an Attendant still
 * gets 403, and the same routes still create and update the caller's own records.
 */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const put = (url: string, token: string, body: unknown) =>
  api.app.inject({
    method: 'PUT',
    url,
    remoteAddress: '10.2.0.1',
    headers: { authorization: `Bearer ${token}` },
    payload: body as Record<string, unknown>,
  });

async function rows(businessId: string, table: 'supplier' | 'purchase_order', id: string) {
  const c = await api.db.ownerClient();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
    const r = await c.query(`SELECT * FROM "${table}" WHERE id = $1 AND business_id = $2`, [
      id,
      businessId,
    ]);
    await c.query('COMMIT');
    return r.rows as Record<string, unknown>[];
  } finally {
    await c.end();
  }
}

async function shop() {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    businessId: t.businessId,
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
  };
}

describe('cross-business supplier and purchase-order upserts (F-1)', () => {
  it('answers 404 to an Owner or Manager, 403 to an Attendant, and changes nothing in the other business', async () => {
    const a = await shop();
    const b = await shop();
    const supplierId = randomUUID();
    const poId = randomUUID();
    expect(
      (await put(`/suppliers/${supplierId}`, b.owner, { name: 'B supplier', leadTimeDays: 2 }))
        .statusCode,
    ).toBe(204);
    expect(
      (
        await put(`/purchase-orders/${poId}`, b.owner, {
          supplierId,
          status: 'draft',
          lines: [],
        })
      ).statusCode,
    ).toBe(204);
    const supplierBefore = await rows(b.businessId, 'supplier', supplierId);
    const poBefore = await rows(b.businessId, 'purchase_order', poId);
    expect(supplierBefore).toHaveLength(1);
    expect(poBefore).toHaveLength(1);

    for (const [role, token] of [
      ['owner', a.owner],
      ['manager', a.manager],
      ['attendant', a.attendant],
    ] as const) {
      const expected = role === 'attendant' ? 403 : 404;
      const sup = await put(`/suppliers/${supplierId}`, token, {
        name: 'A takes over',
        leadTimeDays: 9,
      });
      expect(sup.statusCode, `${role} supplier: ${sup.body}`).toBe(expected);
      const po = await put(`/purchase-orders/${poId}`, token, {
        supplierId,
        status: 'received',
        lines: [],
      });
      expect(po.statusCode, `${role} purchase order: ${po.body}`).toBe(expected);
      for (const res of [sup, po]) {
        expect(res.body).not.toContain('B supplier');
        if (expected === 404) expect(res.json<{ code: string }>().code).toBe('not_found');
      }
    }
    expect(await rows(b.businessId, 'supplier', supplierId)).toEqual(supplierBefore);
    expect(await rows(b.businessId, 'purchase_order', poId)).toEqual(poBefore);
    // and A gained nothing under that id
    expect(await rows(a.businessId, 'supplier', supplierId)).toEqual([]);
    expect(await rows(a.businessId, 'purchase_order', poId)).toEqual([]);
  });

  it("still creates and updates a business's own supplier and purchase order", async () => {
    const a = await shop();
    const supplierId = randomUUID();
    const poId = randomUUID();
    for (const name of ['First', 'Second']) {
      expect(
        (await put(`/suppliers/${supplierId}`, a.manager, { name, leadTimeDays: 3 })).statusCode,
      ).toBe(204);
    }
    expect((await rows(a.businessId, 'supplier', supplierId))[0]?.name).toBe('Second');
    // a sent order must name what is ordered (D-082)
    const productId = randomUUID();
    const unitId = randomUUID();
    expect(
      (
        await api.call('POST', '/products', {
          token: a.owner,
          body: {
            id: productId,
            name: 'Rice',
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
        })
      ).statusCode,
    ).toBe(204);
    for (const status of ['draft', 'sent']) {
      expect(
        (
          await put(`/purchase-orders/${poId}`, a.owner, {
            supplierId,
            status,
            lines: [{ productId, unitId, qty: 1 }],
          })
        ).statusCode,
      ).toBe(204);
    }
    expect((await rows(a.businessId, 'purchase_order', poId))[0]?.status).toBe('sent');
  });
});
