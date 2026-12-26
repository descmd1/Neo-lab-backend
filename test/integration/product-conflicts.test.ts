import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Tenant } from '../support/api.js';

/** D-079: a refused product name says so in a form the app can act on. */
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
const create = (t: Tenant, p: object, key: string = randomUUID()) =>
  api.call('POST', '/products', {
    token: t.owner.accessToken,
    body: p,
    headers: { 'idempotency-key': key },
  });
interface Problem {
  code: string;
  message: string;
  requestId: string;
  details?: { field: string; rule: string; message: string; existingProductId?: string }[];
}
const expectDuplicate = (
  res: { statusCode: number; json: () => unknown },
  existingProductId: string,
) => {
  expect(res.statusCode).toBe(409);
  const body = res.json() as Problem;
  const message = 'A product with this name already exists.';
  expect(body).toEqual({
    code: 'conflict',
    message,
    requestId: body.requestId,
    details: [{ field: 'name', rule: 'duplicate_name', message, existingProductId }],
  });
};
async function shopWith(name: string) {
  const t = await api.register();
  const p = product(name);
  expect((await create(t, p)).statusCode).toBe(204);
  return { t, id: p.id };
}

describe('structured duplicate-name conflicts', () => {
  it('on create, naming the holder of this business only', async () => {
    const other = await shopWith('Garri');
    const mine = await shopWith('Garri');
    expectDuplicate(await create(mine.t, product('GARRI')), mine.id);
    // another business's product neither blocks a name nor appears in a conflict
    const third = await api.register();
    expect((await create(third, product('Garri'))).statusCode).toBe(204);
    expect(mine.id).not.toBe(other.id);
  });

  it('on rename and on restore', async () => {
    const { t, id } = await shopWith('Rice');
    const beans = product('Beans');
    await create(t, beans);
    const token = t.owner.accessToken;
    expectDuplicate(
      await api.call('PATCH', `/products/${beans.id}`, { token, body: { name: 'rice' } }),
      id,
    );
    await api.call('DELETE', `/products/${id}`, { token });
    const replacement = product('Rice');
    expect((await create(t, replacement)).statusCode).toBe(204);
    expectDuplicate(await api.call('POST', `/products/${id}/restore`, { token }), replacement.id);
  });

  it('tells another business nothing: its ids are simply not found', async () => {
    const { id } = await shopWith('Yam');
    const stranger = await api.register();
    const token = stranger.owner.accessToken;
    for (const res of [
      await api.call('PATCH', `/products/${id}`, { token, body: { name: 'Yam' } }),
      await api.call('POST', `/products/${id}/restore`, { token }),
    ]) {
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain(id);
    }
  });

  it('in a bulk add, per rejected entry, while the others are still created', async () => {
    const { t, id } = await shopWith('Crayfish');
    const [dup, fresh, twinA, twinB] = [
      product('crayfish'),
      product('Ogbono'),
      product('Egusi'),
      product('egusi'),
    ];
    const res = await api.call('POST', '/products/bulk', {
      token: t.owner.accessToken,
      body: { products: [dup, fresh, twinA, twinB] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      created: [fresh.id, twinA.id],
      rejected: [
        { id: dup.id, code: 'duplicate_name', existingProductId: id },
        { id: twinB.id, code: 'duplicate_name', existingProductId: twinA.id },
      ],
    });
  });

  it('in a starter-catalogue add', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const held = product('Palm Staple');
    await create(t, held);
    const item = (templateKey: string) => ({
      id: randomUUID(),
      templateKey,
      reorderLevelBase: '0',
      isFavourite: false,
    });
    const res = await api.call('POST', '/products/from-catalogue', {
      token,
      body: { items: [{ ...item('garri-white'), name: 'palm staple' }, item('egusi')] },
    });
    expect(res.statusCode, res.body).toBe(200);
    const results = res.json<{ results: { status: string; existingProductId?: string }[] }>()
      .results;
    expect(results[0]).toMatchObject({ status: 'duplicate_name', existingProductId: held.id });
    expect(results[1]).toMatchObject({ status: 'created' });
    expect(results[1]).not.toHaveProperty('existingProductId');
  });

  it('keeps the same Idempotency-Key usable after a refusal, and tells key reuse apart', async () => {
    const { t } = await shopWith('Pepper');
    const key = randomUUID();
    const refused = product('pepper');
    expect((await create(t, refused, key)).statusCode).toBe(409);
    const renamed = { ...refused, name: 'Pepper (dry)' };
    expect((await create(t, renamed, key)).statusCode).toBe(204);
    expect((await create(t, renamed, key)).statusCode).toBe(204); // an exact retry
    const reused = await create(t, { ...refused, name: 'Something else' }, key);
    expect(reused.statusCode).toBe(409);
    expect(reused.json<Problem>().code).toBe('idempotency_conflict');
    expect(reused.json<Problem>().details).toBeUndefined();
  });
});
