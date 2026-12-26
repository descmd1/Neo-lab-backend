import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Tenant } from '../support/api.js';

/** What a retry really does, as FRONTEND_HANDOVER.md describes it to the app. */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const product = (name: string, id: string = randomUUID()) => ({
  id,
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
});
const post = (t: Tenant, url: string, body: object, key: string) =>
  api.call('POST', url, {
    token: t.owner.accessToken,
    body,
    headers: { 'idempotency-key': key },
  });
async function namesById(t: Tenant): Promise<Record<string, string>> {
  const c = await api.db.ownerClient();
  try {
    const r = await c.query<{ id: string; name: string }>(
      'SELECT id, name FROM product WHERE business_id = $1',
      [t.businessId],
    );
    return Object.fromEntries(r.rows.map((p) => [p.id, p.name]));
  } finally {
    await c.end();
  }
}
async function receipts(key: string): Promise<number> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query('SELECT 1 FROM mutation_receipt WHERE idempotency_key = $1', [key]))
      .rowCount as number;
  } finally {
    await c.end();
  }
}

describe('bulk routes keep no idempotency receipt', () => {
  it('POST /products/bulk: the key is ignored and retries go by product id', async () => {
    const t = await api.register();
    const key = randomUUID();
    const first = product('Garri');
    const refused = product('garri');
    const send = (products: object[]) => post(t, '/products/bulk', { products }, key);

    const res = await send([first, refused]);
    expect(res.json()).toMatchObject({ created: [first.id], rejected: [{ id: refused.id }] });
    expect(await receipts(key)).toBe(0);
    expect((await send([first, refused])).json()).toEqual(res.json());

    // the same key with other content is accepted: the refused entry renamed, the created one edited
    const retry = await send([
      { ...first, name: 'Edited garri' },
      { ...refused, name: 'Garri (white)' },
    ]);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ created: [first.id, refused.id], rejected: [] });
    // "created" for an id that already existed does not apply its changes
    expect(await namesById(t)).toEqual({ [first.id]: 'Garri', [refused.id]: 'Garri (white)' });
    expect(await receipts(key)).toBe(0);
  });

  it('POST /products/from-catalogue: the same', async () => {
    const t = await api.register();
    const key = randomUUID();
    const item = {
      id: randomUUID(),
      templateKey: 'garri-white',
      reorderLevelBase: '0',
      isFavourite: false,
    };
    const send = (name: string) =>
      post(t, '/products/from-catalogue', { items: [{ ...item, name }] }, key);
    expect((await send('First name')).json()).toMatchObject({ results: [{ status: 'created' }] });
    const retry = await send('Second name');
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ results: [{ status: 'exists' }] });
    expect(await namesById(t)).toEqual({ [item.id]: 'First name' });
    expect(await receipts(key)).toBe(0);
  });
});

describe('changing a product that was already created', () => {
  it('POST drops the change under a new key; PATCH applies it', async () => {
    const t = await api.register();
    const key = randomUUID();
    const original = product('Yam flour');
    const edited = { ...original, name: 'Yam flour (fine)', reorderLevelBase: 5 };
    expect((await post(t, '/products', original, key)).statusCode).toBe(204);
    expect(await receipts(key)).toBe(1);

    const sameKey = await post(t, '/products', edited, key);
    expect(sameKey.statusCode).toBe(409);
    expect(sameKey.json<{ code: string }>().code).toBe('idempotency_conflict');

    expect((await post(t, '/products', edited, randomUUID())).statusCode).toBe(204);
    expect(await namesById(t)).toEqual({ [original.id]: 'Yam flour' });

    const patched = await api.call('PATCH', `/products/${original.id}`, {
      token: t.owner.accessToken,
      body: { name: edited.name, reorderLevelBase: edited.reorderLevelBase },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(patched.statusCode, patched.body).toBeLessThan(300);
    expect(await namesById(t)).toEqual({ [original.id]: edited.name });
  });
});
