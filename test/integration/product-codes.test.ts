import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Tenant } from '../support/api.js';

/** POST /products says which code is taken (D-090). */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const product = (name: string, codes: { sku?: string; barcode?: string }) => ({
  id: randomUUID(),
  name,
  category: 'Food',
  reorderLevelBase: 0,
  isFavourite: false,
  units: [
    {
      id: randomUUID(),
      name: 'piece',
      factor: 1,
      isBase: true,
      isDefaultSale: true,
      allowFraction: true,
    },
  ],
  ...codes,
});
const create = (t: Tenant, body: object, key: string = randomUUID()) =>
  api.call('POST', '/products', {
    token: t.owner.accessToken,
    body,
    headers: { 'idempotency-key': key },
  });
async function stored(t: Tenant, key: string): Promise<{ products: number; receipts: number }> {
  const c = await api.db.ownerClient();
  try {
    const p = await c.query('SELECT 1 FROM product WHERE business_id = $1', [t.businessId]);
    const r = await c.query('SELECT 1 FROM mutation_receipt WHERE idempotency_key = $1', [key]);
    return { products: p.rowCount as number, receipts: r.rowCount as number };
  } finally {
    await c.end();
  }
}

const CASES = [
  ['sku', 'duplicate_sku', 'A product with this code already exists.'],
  ['barcode', 'duplicate_barcode', 'A product with this barcode already exists.'],
] as const;

describe.each(CASES)('a taken %s on single create', (field, rule, message) => {
  const refusal = { code: 'conflict', message, details: [{ field, rule, message }] };

  it('is refused with the field and rule, and nothing is stored', async () => {
    const t = await api.register();
    expect((await create(t, product('First', { [field]: 'A1' }))).statusCode).toBe(204);
    const key = randomUUID();
    const res = await create(t, product('Second', { [field]: ' A1 ' }), key);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject(refusal);
    expect(await stored(t, key)).toEqual({ products: 1, receipts: 0 });
  });

  it('stays taken after the product is deleted', async () => {
    const t = await api.register();
    const first = product('First', { [field]: 'A1' });
    expect((await create(t, first)).statusCode).toBe(204);
    const gone = await api.call('DELETE', `/products/${first.id}`, { token: t.owner.accessToken });
    expect(gone.statusCode, gone.body).toBe(204);
    const res = await create(t, product('Second', { [field]: 'A1' }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject(refusal);
  });

  it('is free in another business', async () => {
    const a = await api.register();
    const b = await api.register();
    expect((await create(a, product('Same', { [field]: 'A1' }))).statusCode).toBe(204);
    expect((await create(b, product('Same', { [field]: 'A1' }))).statusCode).toBe(204);
  });

  it('does not affect a replay of the request that took it', async () => {
    const t = await api.register();
    const body = product('First', { [field]: 'A1' });
    const key = randomUUID();
    expect((await create(t, body, key)).statusCode).toBe(204);
    expect((await create(t, body, key)).statusCode).toBe(204);
    // the same id under a new key is still the same product, not a clash with itself
    expect((await create(t, body)).statusCode).toBe(204);
    expect(await stored(t, key)).toEqual({ products: 1, receipts: 1 });
  });

  it('can be corrected and sent again with the same key and product id', async () => {
    const t = await api.register();
    expect((await create(t, product('First', { [field]: 'A1' }))).statusCode).toBe(204);
    const second = product('Second', { [field]: 'A1' });
    const key = randomUUID();
    expect((await create(t, second, key)).statusCode).toBe(409);
    expect((await create(t, { ...second, [field]: 'B2' }, key)).statusCode).toBe(204);
    expect(await stored(t, key)).toEqual({ products: 2, receipts: 1 });
  });
});
