import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/** POST /products/bulk (D-077): the PWA's bulk add, against real PostgreSQL. */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

/** The shape the PWA sends: whole products with client ids and fields the server ignores. */
const product = (name: string, extra: Record<string, unknown> = {}) => {
  const id = randomUUID();
  const unit = (label: string, factor: number, isBase: boolean) => ({
    id: randomUUID(),
    productId: id,
    name: label,
    factor,
    isBase,
    isDefaultSale: isBase,
    allowFraction: true,
    ...(isBase ? { sellPriceMinor: 2000 } : {}),
  });
  return {
    id,
    name,
    category: 'Fish & meat',
    reorderLevelBase: 0,
    isFavourite: false,
    updatedAt: new Date().toISOString(),
    units: [unit('piece', 1, true), unit('pack', 10, false)],
    ...extra,
  };
};
interface Result {
  created: string[];
  rejected: { id: string; code: string }[];
}
const bulk = (token: string, products: unknown[]) =>
  api.call('POST', '/products/bulk', {
    token,
    body: { products },
    headers: { 'idempotency-key': randomUUID() },
  });
const ok = async (token: string, products: unknown[]): Promise<Result> => {
  const res = await bulk(token, products);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Result>();
};
const names = async (businessId: string): Promise<string[]> => {
  const c = await api.db.ownerClient();
  try {
    const r = await c.query<{ name: string }>(
      'SELECT name FROM product WHERE business_id = $1 ORDER BY name',
      [businessId],
    );
    return r.rows.map((x) => x.name);
  } finally {
    await c.end();
  }
};

describe('POST /products/bulk', () => {
  it('creates every product with its units for the Owner and the Manager', async () => {
    const t = await api.register();
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const first = [product('Stockfish'), product('Dried catfish')];
    expect(await ok(t.owner.accessToken, first)).toEqual({
      created: first.map((p) => p.id),
      rejected: [],
    });
    await ok(manager.accessToken, [product('Crayfish')]);
    expect(await names(t.businessId)).toEqual(['Crayfish', 'Dried catfish', 'Stockfish']);
    const units = await api.call('GET', `/products/${first[0]?.id}/units`, {
      token: t.owner.accessToken,
    });
    expect(units.body).toContain('"pack"');
  });

  it('refuses an Attendant and an anonymous caller, creating nothing', async () => {
    const t = await api.register();
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    expect((await bulk(attendant.accessToken, [product('No')])).statusCode).toBe(403);
    const anon = await api.call('POST', '/products/bulk', { body: { products: [product('No')] } });
    expect(anon.statusCode).toBe(401);
    expect(await names(t.businessId)).toEqual([]);
  });

  it('is safe to send again: same ids are reported as created and nothing is duplicated', async () => {
    const t = await api.register();
    const products = [product('Yam'), product('Plantain')];
    await ok(t.owner.accessToken, products);
    expect(await ok(t.owner.accessToken, products)).toEqual({
      created: products.map((p) => p.id),
      rejected: [],
    });
    expect(await names(t.businessId)).toEqual(['Plantain', 'Yam']);
  });

  it('leaves out a taken name, SKU or barcode and says which, creating the rest', async () => {
    const t = await api.register();
    await ok(t.owner.accessToken, [product('Garri', { sku: 'G1', barcode: '111' })]);
    const sameName = product('GARRI');
    const sameSku = product('Other one', { sku: 'G1' });
    const sameBarcode = product('Other two', { barcode: '111' });
    const fresh = product('Beans');
    const twin = product('beans');
    const r = await ok(t.owner.accessToken, [sameName, sameSku, sameBarcode, fresh, twin]);
    expect(r.created).toEqual([fresh.id]);
    expect(r.rejected.map((x) => [x.id, x.code])).toEqual([
      [sameName.id, 'duplicate_name'],
      [sameSku.id, 'duplicate_sku'],
      [sameBarcode.id, 'duplicate_barcode'],
      [twin.id, 'duplicate_name'],
    ]);
    expect(await names(t.businessId)).toEqual(['Beans', 'Garri']);
  });

  it('refuses the whole request when any product is invalid, naming the field', async () => {
    const t = await api.register();
    const good = product('Good');
    const res = await bulk(t.owner.accessToken, [good, product('')]);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json<{ details: { field: string }[] }>().details[0]?.field).toBe('products.1.name');

    for (const products of [
      [],
      Array.from({ length: 101 }, (_, i) => product(`P${i}`)),
      [good, { ...product('Same id'), id: good.id }],
      [good, { ...product('Same units'), units: good.units }],
      [{ ...product('No id'), id: undefined }],
      [{ ...product('No units'), units: [] }],
    ]) {
      expect((await bulk(t.owner.accessToken, products)).statusCode).toBe(400);
    }
    expect(await names(t.businessId)).toEqual([]);
  });

  it('accepts exactly 100 products', async () => {
    const t = await api.register();
    const r = await ok(
      t.owner.accessToken,
      Array.from({ length: 100 }, (_, i) => product(`P${i}`)),
    );
    expect(r.created).toHaveLength(100);
  });

  it('rolls everything back when a later product cannot be stored', async () => {
    const t = await api.register();
    const first = product('First');
    await ok(t.owner.accessToken, [first]);
    // a new product reusing a stored unit id fails in the database, after "Second" was inserted
    const res = await bulk(t.owner.accessToken, [
      product('Second'),
      { ...product('Third'), units: first.units },
    ]);
    expect(res.statusCode, res.body).toBe(409);
    expect(await names(t.businessId)).toEqual(['First']);
  });

  it('keeps businesses apart: another business cannot take or see an id, and names do not clash', async () => {
    const a = await api.register();
    const b = await api.register();
    const mine = product('Shared name');
    await ok(a.owner.accessToken, [mine]);
    await ok(b.owner.accessToken, [product('Shared name')]);
    const stolen = await bulk(b.owner.accessToken, [
      product('B extra'),
      { ...product('Taken id'), id: mine.id },
    ]);
    expect(stolen.statusCode, stolen.body).toBe(409);
    expect(stolen.body).not.toContain('Shared name');
    expect(await names(a.businessId)).toEqual(['Shared name']);
    expect(await names(b.businessId)).toEqual(['Shared name']);
  });

  it('two requests at the same moment cannot create the same name twice', async () => {
    const t = await api.register();
    const [one, two] = await Promise.all([
      ok(t.owner.accessToken, [product('Race')]),
      ok(t.owner.accessToken, [product('Race')]),
    ]);
    expect(one.created.length + two.created.length).toBe(1);
    expect(await names(t.businessId)).toEqual(['Race']);
  });
});
