import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Session, type Tenant } from '../support/api.js';

let api: Api;
let mediaDir: string;
beforeAll(async () => {
  mediaDir = await mkdtemp(path.join(os.tmpdir(), 'afro-media-'));
  api = await startApi({
    env: { MEDIA_STORAGE: 'local', MEDIA_LOCAL_DIR: mediaDir, MEDIA_MAX_BYTES: '4096' },
  });
});
afterAll(async () => {
  await api.close();
  await rm(mediaDir, { recursive: true, force: true });
});

interface ErrorBody {
  code: string;
  details?: { field: string; rule: string }[];
}
interface UnitView {
  id: string;
  name: string;
  factor: string;
  isBase: boolean;
}
interface ProductBody {
  id: string;
  name: string;
  category: string;
  categoryId: string | null;
  sku?: string;
  barcode?: string;
  photo: { path: string } | null;
  deletedAt?: string;
  units: UnitView[];
}
interface Page {
  items: ProductBody[];
  nextCursor: string | null;
}

const req = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> | Buffer }),
    headers: { authorization: `Bearer ${token}`, ...headers },
  });

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(100, 1),
]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([1, 0, 0, 0]),
  Buffer.from('WEBP'),
  Buffer.alloc(50, 2),
]);

const kg = (): Record<string, unknown> => ({
  id: randomUUID(),
  name: 'kg',
  factor: 1,
  isBase: true,
  isDefaultSale: false,
  allowFraction: true,
});

async function addProduct(
  token: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string; name: string }> {
  const id = randomUUID();
  const name = (overrides.name as string | undefined) ?? `Product ${id.slice(0, 8)}`;
  const res = await req('POST', '/products', token, {
    id,
    name,
    category: '',
    reorderLevelBase: 0,
    isFavourite: false,
    units: [kg()],
    ...overrides,
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, name };
}

async function shop(): Promise<{
  t: Tenant;
  owner: string;
  manager: string;
  attendant: string;
  attendantSession: Session;
}> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    t,
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    attendantSession: attendant,
  };
}

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

describe('list and search', () => {
  it('lists, filters by name/SKU/barcode ignoring case, and matches wildcards literally', async () => {
    const s = await shop();
    const garri = await addProduct(s.owner, { name: 'Garri (white)', sku: 'GR-001' });
    await addProduct(s.owner, { name: 'Rice (local)', barcode: '5012345678900' });
    await addProduct(s.owner, { name: '100% Palm oil' });
    await addProduct(s.owner, { name: 'Snail_big' });

    const all = (await req('GET', '/products', s.owner)).json<Page>();
    expect(all.items.map((p) => p.name)).toEqual([
      '100% Palm oil',
      'Garri (white)',
      'Rice (local)',
      'Snail_big',
    ]);
    expect(all.nextCursor).toBeNull();

    const names = async (q: string) =>
      (await req('GET', `/products?q=${encodeURIComponent(q)}`, s.owner))
        .json<Page>()
        .items.map((p) => p.name);
    expect(await names('GARRI')).toEqual(['Garri (white)']);
    expect(await names('gr-001')).toEqual(['Garri (white)']);
    expect(await names('5012345678900')).toEqual(['Rice (local)']);
    expect(await names('%')).toEqual(['100% Palm oil']); // not "everything"
    expect(await names('_')).toEqual(['Snail_big']); // not "any one character"
    expect(await names('no-such-product')).toEqual([]);
    expect(await names('   ')).toHaveLength(4); // blank = no filter

    const one = (await req('GET', `/products/${garri.id}`, s.owner)).json<ProductBody>();
    expect(one).toMatchObject({ id: garri.id, sku: 'GR-001', photo: null });
    expect(one.units).toHaveLength(1);
  });

  it('puts exact matches first, then prefix matches, then the rest', async () => {
    const s = await shop();
    await addProduct(s.owner, { name: 'Sweet palm oil' });
    await addProduct(s.owner, { name: 'Palm oil' });
    await addProduct(s.owner, { name: 'Palm oil (5 L)' });
    const res = await req('GET', '/products?q=palm%20oil', s.owner);
    expect(res.json<Page>().items.map((p) => p.name)).toEqual([
      'Palm oil',
      'Palm oil (5 L)',
      'Sweet palm oil',
    ]);
  });

  it('pages without gaps or repeats, and refuses a cursor it did not make', async () => {
    const s = await shop();
    for (let i = 0; i < 7; i += 1) await addProduct(s.owner, { name: `Item ${i}` });
    // twins can only come from data stored before D-078; the id still breaks the tie
    const twin = await addProduct(s.owner, { name: 'Item 7' });
    const owner = await api.db.ownerClient();
    try {
      await owner.query(`UPDATE product SET name = 'Item 3' WHERE id = $1`, [twin.id]);
    } finally {
      await owner.end();
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/products?limit=3${cursor === null ? '' : `&cursor=${cursor}`}`;
      const page = (await req('GET', url, s.owner)).json<Page>();
      seen.push(...page.items.map((p) => p.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);

    // paging also works while searching (rank is part of the cursor)
    await addProduct(s.owner, { name: 'Item' });
    const first = (await req('GET', '/products?q=item&limit=2', s.owner)).json<Page>();
    expect(first.items[0]?.name).toBe('Item');
    const second = (
      await req('GET', `/products?q=item&limit=2&cursor=${first.nextCursor}`, s.owner)
    ).json<Page>();
    expect(second.items.map((p) => p.id)).not.toContain(first.items[0]?.id);

    for (const cursorText of ['nonsense', Buffer.from('{"r":9}').toString('base64url')]) {
      const bad = await req('GET', `/products?cursor=${cursorText}`, s.owner);
      expect(bad.statusCode).toBe(400);
      expect(bad.json<ErrorBody>().code).toBe('validation_failed');
    }
  });

  it('rejects bad query parameters', async () => {
    const s = await shop();
    for (const url of [
      '/products?limit=0',
      '/products?limit=201',
      '/products?archived=maybe',
      '/products?categoryId=nope',
      '/products?q=' + 'x'.repeat(101),
      '/products?unknown=1',
    ]) {
      const res = await req('GET', url, s.owner);
      expect(res.statusCode, url).toBe(400);
      expect(res.json<ErrorBody>().code).toBe('validation_failed');
    }
    expect((await req('GET', '/products/not-a-uuid', s.owner)).statusCode).toBe(400);
    expect((await req('GET', `/products/${randomUUID()}`, s.owner)).statusCode).toBe(404);
  });

  it('answers a search among 1,500 products in under 300 ms', async () => {
    const s = await shop();
    await ownerQuery(
      `INSERT INTO product (business_id, name, sku, reorder_level)
       SELECT $1, 'Product ' || g || ' ' || md5(g::text), 'SKU-' || g, 0 FROM generate_series(1, 1500) g`,
      [s.t.businessId],
    );
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      const res = await req('GET', '/products?q=Product%2077&limit=50', s.owner);
      times.push(performance.now() - start);
      expect(res.statusCode).toBe(200);
      expect(res.json<Page>().items.length).toBeGreaterThan(0);
    }
    expect(Math.min(...times)).toBeLessThan(300);
  });

  it('hides archived products unless asked, keeps them readable by id, and can restore them', async () => {
    const s = await shop();
    const keep = await addProduct(s.owner, { name: 'Keep' });
    const gone = await addProduct(s.owner, { name: 'Gone' });
    expect((await req('DELETE', `/products/${gone.id}`, s.owner)).statusCode).toBe(204);

    const list = async (archived?: string) =>
      (
        await req(
          'GET',
          `/products${archived === undefined ? '' : `?archived=${archived}`}`,
          s.owner,
        )
      )
        .json<Page>()
        .items.map((p) => p.id);
    expect(await list()).toEqual([keep.id]);
    expect((await list('include')).sort()).toEqual([keep.id, gone.id].sort());
    expect(await list('only')).toEqual([gone.id]);
    const archived = (await req('GET', `/products/${gone.id}`, s.owner)).json<ProductBody>();
    expect(archived.deletedAt).toBeTypeOf('string');

    expect((await req('POST', `/products/${gone.id}/restore`, s.owner)).statusCode).toBe(204);
    expect((await list()).sort()).toEqual([keep.id, gone.id].sort());
    expect(
      (await req('GET', `/products/${gone.id}`, s.owner)).json<ProductBody>().deletedAt,
    ).toBeUndefined();
    expect((await req('POST', `/products/${randomUUID()}/restore`, s.owner)).statusCode).toBe(404);
  });

  it('stores an optional barcode (unique per business) and keeps it out when unset', async () => {
    const s = await shop();
    const a = await addProduct(s.owner, { barcode: '12345' });
    const b = await addProduct(s.owner);
    expect((await req('GET', `/products/${a.id}`, s.owner)).json<ProductBody>().barcode).toBe(
      '12345',
    );
    expect(
      (await req('GET', `/products/${b.id}`, s.owner)).json<ProductBody>().barcode,
    ).toBeUndefined();
    const clash = await req('PATCH', `/products/${b.id}`, s.owner, { barcode: '12345' });
    expect(clash.statusCode).toBe(409);
    expect((await req('PATCH', `/products/${b.id}`, s.owner, { barcode: '999' })).statusCode).toBe(
      204,
    );
    expect((await req('PATCH', `/products/${b.id}`, s.owner, { barcode: null })).statusCode).toBe(
      204,
    );
    // another business may use the same code
    const other = await shop();
    await addProduct(other.owner, { barcode: '12345' });
  });
});

describe('categories', () => {
  it('creates once per name (any letter case), renames, counts active products, deletes only when unused', async () => {
    const s = await shop();
    const made = await req('POST', '/categories', s.owner, { name: 'Grains' });
    expect(made.statusCode).toBe(201);
    const grains = made.json<{ id: string; name: string; productCount: number }>();
    const again = await req('POST', '/categories', s.owner, { name: 'GRAINS' });
    expect(again.json<{ id: string }>().id).toBe(grains.id);

    const withId = randomUUID();
    const mine = await req('POST', '/categories', s.owner, { id: withId, name: 'Spices' });
    expect(mine.json<{ id: string }>().id).toBe(withId);
    // an id that belongs to another name is refused
    expect(
      (await req('POST', '/categories', s.owner, { id: randomUUID(), name: 'spices' })).statusCode,
    ).toBe(409);
    expect(
      (await req('POST', '/categories', s.owner, { id: withId, name: 'Other' })).statusCode,
    ).toBe(409);

    const p = await addProduct(s.owner, { name: 'Garri', category: 'Grains' });
    await addProduct(s.owner, { name: 'Old', category: 'Grains' });
    await req(
      'DELETE',
      `/products/${(await addProduct(s.owner, { category: 'Grains' })).id}`,
      s.owner,
    );
    const list = (await req('GET', '/categories', s.owner)).json<
      { id: string; name: string; productCount: number }[]
    >();
    expect(list.map((c) => [c.name, c.productCount])).toEqual([
      ['Grains', 2], // the archived one is not counted
      ['Spices', 0],
    ]);

    const byCategory = (
      await req('GET', `/products?categoryId=${grains.id}`, s.owner)
    ).json<Page>();
    expect(byCategory.items).toHaveLength(2);
    expect(byCategory.items.find((x) => x.id === p.id)?.category).toBe('Grains');

    const rename = await req('PATCH', `/categories/${grains.id}`, s.owner, {
      name: 'Flour & grains',
    });
    expect(rename.json<{ name: string }>().name).toBe('Flour & grains');
    expect(
      (await req('PATCH', `/categories/${grains.id}`, s.owner, { name: 'spices' })).statusCode,
    ).toBe(409);
    expect(
      (await req('PATCH', `/categories/${grains.id}`, s.owner, { name: '  ' })).statusCode,
    ).toBe(400);
    expect(
      (await req('PATCH', `/categories/${randomUUID()}`, s.owner, { name: 'x' })).statusCode,
    ).toBe(404);

    expect((await req('DELETE', `/categories/${grains.id}`, s.owner)).statusCode).toBe(409);
    expect((await req('DELETE', `/categories/${withId}`, s.owner)).statusCode).toBe(204);
    expect((await req('DELETE', `/categories/${withId}`, s.owner)).statusCode).toBe(404);
  });
});

describe('seeded catalogue and bulk add', () => {
  const item = (templateKey: string, extra: Record<string, unknown> = {}) => ({
    templateKey,
    id: randomUUID(),
    ...extra,
  });

  it('lists the seeded catalogue with search and marks what the business already has', async () => {
    const s = await shop();
    const all = (await req('GET', '/catalogue', s.owner)).json<
      { key: string; name: string; category: string; alreadyAdded: boolean; units: unknown[] }[]
    >();
    expect(all.length).toBeGreaterThanOrEqual(15);
    expect(all.every((t) => !t.alreadyAdded)).toBe(true);
    const garri = all.find((t) => t.key === 'garri-white');
    expect(garri?.units.length).toBeGreaterThan(1);

    const found = (await req('GET', '/catalogue?q=GARRI', s.owner)).json<{ key: string }[]>();
    expect(found.map((t) => t.key)).toContain('garri-white');
    expect(found.length).toBeLessThan(all.length);
    const cat = (
      await req('GET', `/catalogue?category=${encodeURIComponent(garri?.category ?? '')}`, s.owner)
    ).json<{ category: string }[]>();
    expect(cat.length).toBeGreaterThan(0);
    expect(cat.every((t) => t.category === garri?.category)).toBe(true);

    await req('POST', '/products/from-catalogue', s.owner, { items: [item('garri-white')] });
    const after = (await req('GET', '/catalogue?q=garri', s.owner)).json<
      { key: string; alreadyAdded: boolean }[]
    >();
    expect(after.find((t) => t.key === 'garri-white')?.alreadyAdded).toBe(true);
    // the older route still answers
    expect((await req('GET', '/catalogue/templates', s.owner)).statusCode).toBe(200);
  });

  it('adds 30 products in one request, with units and prices, and a repeat changes nothing', async () => {
    const s = await shop();
    const keys = (await req('GET', '/catalogue', s.owner))
      .json<{ key: string }[]>()
      .map((t) => t.key);
    // 30 items: every template, then repeats under a different name (allowed: names differ)
    const items = Array.from({ length: 30 }, (_, i) => {
      const key = keys[i % keys.length] ?? 'garri-white';
      return item(key, i < keys.length ? {} : { name: `${key} variant ${i}` });
    });
    items[0] = item('garri-white', {
      prices: { cup: 25000, KG: 90000 },
      isFavourite: true,
      reorderLevelBase: '5',
    });

    const res = await req('POST', '/products/from-catalogue', s.owner, { items });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ results: { id: string; status: string; unitIds: string[] }[] }>();
    expect(body.results).toHaveLength(30);
    expect(body.results.every((r) => r.status === 'created')).toBe(true);

    const count = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM product WHERE business_id = $1',
      [s.t.businessId],
    );
    expect(Number(count[0]?.n)).toBe(30);

    const first = (await req('GET', `/products/${items[0].id}`, s.owner)).json<
      ProductBody & { reorderLevelBase: string; isFavourite: boolean }
    >();
    expect(first.isFavourite).toBe(true);
    expect(first.reorderLevelBase).toBe('5');
    expect(first.category).toBe('Grains & flour');
    expect(first.units.map((u) => u.name)).toEqual(['cup', 'kg', 'paint bucket', '50 kg bag']);
    const prices = Object.fromEntries(
      first.units.map((u) => [
        u.name,
        (u as unknown as { sellPriceMinor?: number }).sellPriceMinor,
      ]),
    );
    expect(prices).toMatchObject({ cup: 25000, kg: 90000 });
    expect(first.units.filter((u) => u.isBase)).toHaveLength(1);

    // the same request again: nothing new, same unit ids come back
    const repeat = await req('POST', '/products/from-catalogue', s.owner, { items });
    const again = repeat.json<{ results: { id: string; status: string; unitIds: string[] }[] }>();
    expect(again.results.every((r) => r.status === 'exists')).toBe(true);
    expect(again.results.map((r) => [...r.unitIds].sort())).toEqual(
      body.results.map((r) => [...r.unitIds].sort()),
    );
    const after = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM product WHERE business_id = $1',
      [s.t.businessId],
    );
    expect(Number(after[0]?.n)).toBe(30);
  });

  it('skips a product whose name is already in use, and says so', async () => {
    const s = await shop();
    await addProduct(s.owner, { name: 'garri (WHITE)' });
    const res = await req('POST', '/products/from-catalogue', s.owner, {
      items: [item('garri-white'), item('egusi')],
    });
    expect(res.json<{ results: { status: string }[] }>().results.map((r) => r.status)).toEqual([
      'duplicate_name',
      'created',
    ]);
  });

  it('is all or nothing: one invalid item stops the whole request', async () => {
    const s = await shop();
    const clash = await req('POST', '/products/from-catalogue', s.owner, {
      items: [
        item('garri-white', { sku: 'SAME' }),
        item('egusi', { sku: 'SAME' }), // second use of the SKU fails in the database
      ],
    });
    expect(clash.statusCode).toBe(409);
    const unknown = await req('POST', '/products/from-catalogue', s.owner, {
      items: [item('garri-white'), item('not-in-catalogue')],
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json<ErrorBody>().details?.[0]?.field).toBe('items.1.templateKey');
    const rows = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM product WHERE business_id = $1',
      [s.t.businessId],
    );
    expect(Number(rows[0]?.n)).toBe(0);
  });

  it('validates the request shape', async () => {
    const s = await shop();
    const post = (body: unknown) => req('POST', '/products/from-catalogue', s.owner, body);
    const id = randomUUID();
    for (const body of [
      {},
      { items: [] },
      { items: Array.from({ length: 101 }, () => item('garri-white')) },
      { items: [{ templateKey: 'garri-white' }] }, // no id
      { items: [{ templateKey: 'garri-white', id: 'nope' }] },
      {
        items: [
          { templateKey: 'garri-white', id },
          { templateKey: 'egusi', id },
        ],
      }, // repeated id
      { items: [item('garri-white', { prices: { teaspoon: 5 } })] }, // not a unit of the template
      { items: [item('garri-white', { prices: { cup: -1 } })] },
      { items: [item('garri-white', { prices: { cup: 1.5 } })] },
      { items: [item('garri-white', { surprise: true })] },
    ]) {
      const res = await post(body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json<ErrorBody>().code).toBe('validation_failed');
    }
  });
});

describe('unit conversion', () => {
  it('converts a 50 kg bag to cups and back, exactly', async () => {
    const s = await shop();
    const id = randomUUID();
    await req('POST', '/products/from-catalogue', s.owner, {
      items: [{ templateKey: 'garri-white', id }],
    });
    const convert = async (qty: string, from: string, to: string) =>
      (
        await req(
          'GET',
          `/products/${id}/convert?qty=${qty}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
          s.owner,
        )
      ).json<{ result: string; baseQty: string }>();

    expect(await convert('1', '50 kg bag', 'cup')).toMatchObject({ result: '200', baseQty: '50' });
    expect(await convert('200', 'cup', '50 kg bag')).toMatchObject({ result: '1', baseQty: '50' });
    expect(await convert('1', '50 kg bag', 'kg')).toMatchObject({ result: '50' });
    expect(await convert('50', 'KG', '50 kg bag')).toMatchObject({ result: '1' });
    expect(await convert('1', 'cup', '50 kg bag')).toMatchObject({ result: '0.005' });
    expect(await convert('2.5', 'paint bucket', 'cup')).toMatchObject({ result: '40' });
    expect(await convert('0', 'cup', 'kg')).toMatchObject({ result: '0' });

    // by id
    const units = (await req('GET', `/products/${id}/units`, s.owner)).json<UnitView[]>();
    expect(units.map((u) => u.name)).toEqual(['cup', 'kg', 'paint bucket', '50 kg bag']);
    const bag = units.find((u) => u.name === '50 kg bag')?.id ?? '';
    const cup = units.find((u) => u.name === 'cup')?.id ?? '';
    expect(await convert('3', bag, cup)).toMatchObject({ result: '600' });
  });

  it('keeps factors per product: "cup" of two products are unrelated', async () => {
    const s = await shop();
    const mk = async (name: string, cupFactor: number) => {
      const pid = randomUUID();
      await req('POST', '/products', s.owner, {
        id: pid,
        name,
        category: '',
        reorderLevelBase: 0,
        isFavourite: false,
        units: [
          kg(),
          {
            id: randomUUID(),
            name: 'cup',
            factor: cupFactor,
            isBase: false,
            isDefaultSale: true,
            allowFraction: false,
          },
        ],
      });
      return pid;
    };
    const rice = await mk('Rice', 0.5);
    const egusi = await mk('Egusi', 0.2);
    const r = await req('GET', `/products/${rice}/convert?qty=10&from=cup&to=kg`, s.owner);
    const e = await req('GET', `/products/${egusi}/convert?qty=10&from=cup&to=kg`, s.owner);
    expect(r.json<{ result: string }>().result).toBe('5');
    expect(e.json<{ result: string }>().result).toBe('2');
    // a unit id of another product is not a unit of this one
    const egusiCup = (await req('GET', `/products/${egusi}/units`, s.owner))
      .json<UnitView[]>()
      .find((u) => u.name === 'cup')?.id;
    const wrong = await req(
      'GET',
      `/products/${rice}/convert?qty=1&from=${egusiCup}&to=kg`,
      s.owner,
    );
    expect(wrong.statusCode).toBe(400);
  });

  it('rounds half-up at six places and rejects bad input', async () => {
    const s = await shop();
    const id = randomUUID();
    await req('POST', '/products', s.owner, {
      id,
      name: 'Odd',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        kg(),
        {
          id: randomUUID(),
          name: 'third',
          factor: 0.333333,
          isBase: false,
          isDefaultSale: false,
          allowFraction: true,
        },
        {
          id: randomUUID(),
          name: 'seven',
          factor: 7,
          isBase: false,
          isDefaultSale: false,
          allowFraction: true,
        },
      ],
    });
    const r = await req('GET', `/products/${id}/convert?qty=1&from=kg&to=seven`, s.owner);
    expect(r.json<{ result: string }>().result).toBe('0.142857'); // 1/7 = 0.142857142..
    const half = await req('GET', `/products/${id}/convert?qty=0.000001&from=seven&to=kg`, s.owner);
    expect(half.json<{ result: string }>().result).toBe('0.000007');

    for (const q of [
      'qty=-1&from=kg&to=seven',
      'qty=abc&from=kg&to=seven',
      'qty=1.1234567&from=kg&to=seven',
      'qty=1&from=kg',
      'qty=1&from=kg&to=nope',
      'qty=1&from=kg&to=seven&extra=1',
    ]) {
      const res = await req('GET', `/products/${id}/convert?${q}`, s.owner);
      expect(res.statusCode, q).toBe(400);
    }
    expect(
      (await req('GET', `/products/${randomUUID()}/convert?qty=1&from=a&to=b`, s.owner)).statusCode,
    ).toBe(404);
  });
});

describe('photos', () => {
  const upload = (token: string, id: string, data: Buffer, type = 'image/jpeg') =>
    req('PUT', `/products/${id}/photo`, token, data, { 'content-type': type });
  const files = async (): Promise<string[]> => {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else out.push(p);
      }
    };
    await walk(mediaDir);
    return out;
  };

  it('stores a photo through the storage port, serves it back, replaces it and removes it', async () => {
    const s = await shop();
    const p = await addProduct(s.owner);
    const res = await upload(s.manager, p.id, JPEG);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      path: `/products/${p.id}/photo`,
      bytes: JPEG.length,
      contentType: 'image/jpeg',
    });
    // the database holds a key, never the bytes
    const row = await ownerQuery<{ photo_key: string; photo_url: string | null }>(
      'SELECT photo_key, photo_url FROM product WHERE id = $1',
      [p.id],
    );
    expect(row[0]?.photo_key).toMatch(
      new RegExp(`^${s.t.businessId}/products/${p.id}/[0-9a-f]{32}\\.jpg$`),
    );
    expect(row[0]?.photo_url).toBeNull();
    expect((await req('GET', `/products/${p.id}`, s.owner)).json<ProductBody>().photo).toEqual({
      path: `/products/${p.id}/photo`,
    });

    // an attendant can look at it
    const got = await req('GET', `/products/${p.id}/photo`, s.attendant);
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/jpeg');
    expect(got.headers['cache-control']).toBe('private, no-cache');
    expect(got.rawPayload.equals(JPEG)).toBe(true);
    const etag = got.headers.etag as string;
    const cached = await req('GET', `/products/${p.id}/photo`, s.attendant, undefined, {
      'if-none-match': etag,
    });
    expect(cached.statusCode).toBe(304);

    // replacing removes the old file
    const before = await files();
    expect(before.some((f) => f.includes(p.id))).toBe(true);
    const png = await upload(s.owner, p.id, PNG, 'image/png');
    expect(png.statusCode).toBe(200);
    const mine = (await files()).filter((f) => f.includes(p.id));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/\.png$/);
    const gotPng = await req('GET', `/products/${p.id}/photo`, s.owner);
    expect(gotPng.headers['content-type']).toBe('image/png');
    expect((await upload(s.owner, p.id, WEBP, 'image/webp; charset=binary')).statusCode).toBe(200);

    // removing deletes the file and the key
    expect((await req('DELETE', `/products/${p.id}/photo`, s.owner)).statusCode).toBe(204);
    expect((await files()).filter((f) => f.includes(p.id))).toHaveLength(0);
    expect((await req('GET', `/products/${p.id}/photo`, s.owner)).statusCode).toBe(404);
    expect((await req('GET', `/products/${p.id}`, s.owner)).json<ProductBody>().photo).toBeNull();
    expect((await req('DELETE', `/products/${p.id}/photo`, s.owner)).statusCode).toBe(204);
  });

  it('refuses anything that is not really a JPEG, PNG or WebP, and anything too big', async () => {
    const s = await shop();
    const p = await addProduct(s.owner);
    const expectCode = (res: Awaited<ReturnType<typeof upload>>, status: number): void => {
      expect(res.statusCode, res.body).toBe(status);
    };
    expectCode(await upload(s.owner, p.id, PNG, 'image/jpeg'), 415); // label does not match bytes
    expectCode(
      await upload(s.owner, p.id, Buffer.from('<svg onload="x()"></svg>'), 'image/jpeg'),
      415,
    );
    expectCode(await upload(s.owner, p.id, Buffer.from('<svg></svg>'), 'image/svg+xml'), 415);
    expectCode(await upload(s.owner, p.id, Buffer.from('GIF89a....'), 'image/gif'), 415);
    expectCode(await upload(s.owner, p.id, Buffer.from('plain text'), 'text/plain'), 415);
    expectCode(
      await req('PUT', `/products/${p.id}/photo`, s.owner, { a: 1 }), // JSON body
      415,
    );
    expectCode(await upload(s.owner, p.id, Buffer.alloc(0)), 400);
    expectCode(await upload(s.owner, p.id, Buffer.concat([JPEG, Buffer.alloc(5000)])), 413); // limit is 4096 here
    expect((await files()).filter((f) => f.includes(p.id))).toHaveLength(0);
    const row = await ownerQuery<{ photo_key: string | null }>(
      'SELECT photo_key FROM product WHERE id = $1',
      [p.id],
    );
    expect(row[0]?.photo_key).toBeNull();
  });

  it('serves a photo that came in the older data-URL form, and a new upload replaces it', async () => {
    const s = await shop();
    const url = `data:image/jpeg;base64,${JPEG.toString('base64')}`;
    const p = await addProduct(s.owner, { photoUrl: url });
    expect((await req('GET', `/products/${p.id}`, s.owner)).json<ProductBody>().photo).toEqual({
      path: `/products/${p.id}/photo`,
    });
    const got = await req('GET', `/products/${p.id}/photo`, s.owner);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(JPEG)).toBe(true);
    expect((await upload(s.owner, p.id, PNG, 'image/png')).statusCode).toBe(200);
    const row = await ownerQuery<{ photo_url: string | null }>(
      'SELECT photo_url FROM product WHERE id = $1',
      [p.id],
    );
    expect(row[0]?.photo_url).toBeNull();
    // garbage in the legacy column is not served as an image
    await ownerQuery(
      `UPDATE product SET photo_key = NULL, photo_url = 'data:image/jpeg;base64,AAAA' WHERE id = $1`,
      [p.id],
    );
    expect((await req('GET', `/products/${p.id}/photo`, s.owner)).statusCode).toBe(404);
  });

  it('answers 404 for a product without a photo and 503 when no storage is set up', async () => {
    const s = await shop();
    const p = await addProduct(s.owner);
    expect((await req('GET', `/products/${p.id}/photo`, s.owner)).statusCode).toBe(404);

    const off = await startApi({ env: { MEDIA_STORAGE: 'none' } });
    try {
      const t = await off.register();
      const id = randomUUID();
      const created = await off.app.inject({
        method: 'POST',
        url: '/products',
        headers: { authorization: `Bearer ${t.owner.accessToken}` },
        payload: {
          id,
          name: 'X',
          category: '',
          reorderLevelBase: 0,
          isFavourite: false,
          units: [kg()],
        },
      });
      expect(created.statusCode).toBe(204); // the rest of the catalogue still works
      const put = await off.app.inject({
        method: 'PUT',
        url: `/products/${id}/photo`,
        headers: { authorization: `Bearer ${t.owner.accessToken}`, 'content-type': 'image/jpeg' },
        payload: JPEG,
      });
      expect(put.statusCode).toBe(503);
      expect(put.json<ErrorBody>().code).toBe('service_unavailable');
    } finally {
      await off.close();
    }
  });
});

describe('roles', () => {
  it('lets an attendant read the catalogue but not change it', async () => {
    const s = await shop();
    const p = await addProduct(s.owner, { name: 'Garri' });
    const cat = (await req('POST', '/categories', s.owner, { name: 'Grains' })).json<{
      id: string;
    }>();
    const a = s.attendant;

    for (const url of [
      '/products',
      `/products/${p.id}`,
      `/products/${p.id}/units`,
      `/products/${p.id}/convert?qty=1&from=kg&to=kg`,
      '/categories',
      '/catalogue',
      '/catalogue/templates',
    ]) {
      expect((await req('GET', url, a)).statusCode, url).toBe(200);
    }
    const denied: [string, string, unknown?, Record<string, string>?][] = [
      ['POST', '/products/from-catalogue', { items: [{ templateKey: 'egusi', id: randomUUID() }] }],
      ['POST', `/products/${p.id}/restore`],
      ['PUT', `/products/${p.id}/photo`, JPEG, { 'content-type': 'image/jpeg' }],
      ['DELETE', `/products/${p.id}/photo`],
      ['POST', '/categories', { name: 'New' }],
      ['PATCH', `/categories/${cat.id}`, { name: 'Renamed' }],
      ['DELETE', `/categories/${cat.id}`],
    ];
    for (const [method, url, body, headers] of denied) {
      const res = await req(method as 'POST', url, a, body, headers);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    // nothing changed
    expect(
      (await req('GET', '/categories', s.owner)).json<{ name: string }[]>().map((c) => c.name),
    ).toEqual(['Grains']);

    // a manager may write, but archiving, restoring and deleting categories is the same right
    // the product DELETE already has (owner and manager, never attendant)
    expect((await req('POST', '/categories', s.manager, { name: 'Oils' })).statusCode).toBe(201);
    expect((await req('POST', `/products/${p.id}/restore`, s.manager)).statusCode).toBe(204);
  });

  it('requires a signed-in user for every new route', async () => {
    const id = randomUUID();
    const calls: [string, string][] = [
      ['GET', '/products'],
      ['GET', `/products/${id}`],
      ['GET', `/products/${id}/units`],
      ['GET', `/products/${id}/convert?qty=1&from=a&to=b`],
      ['GET', `/products/${id}/photo`],
      ['PUT', `/products/${id}/photo`],
      ['DELETE', `/products/${id}/photo`],
      ['POST', '/products/from-catalogue'],
      ['POST', `/products/${id}/restore`],
      ['GET', '/catalogue'],
      ['GET', '/categories'],
      ['POST', '/categories'],
      ['PATCH', `/categories/${id}`],
      ['DELETE', `/categories/${id}`],
    ];
    for (const [method, url] of calls) {
      const res = await api.app.inject({ method: method as 'GET', url });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });
});

describe('tenant isolation', () => {
  it("never shows, changes or serves another business's products, categories or photos", async () => {
    const a = await shop();
    const b = await shop();
    const product = await addProduct(a.owner, { name: 'Secret recipe flour', category: 'Private' });
    expect((await upload(a.owner, product.id, JPEG)).statusCode).toBe(200);
    const categoryA =
      (await req('GET', '/categories', a.owner)).json<{ id: string }[]>()[0]?.id ?? '';

    const mine = await addProduct(b.owner, { name: 'Other shop product' });
    const list = (await req('GET', '/products?q=secret', b.owner)).json<Page>();
    expect(list.items).toHaveLength(0);
    expect((await req('GET', '/products', b.owner)).json<Page>().items.map((p) => p.id)).toEqual([
      mine.id,
    ]);
    expect((await req('GET', '/categories', b.owner)).json<unknown[]>()).toEqual([]);

    const probes: [string, string, unknown?, Record<string, string>?][] = [
      ['GET', `/products/${product.id}`],
      ['GET', `/products/${product.id}/units`],
      ['GET', `/products/${product.id}/convert?qty=1&from=kg&to=kg`],
      ['GET', `/products/${product.id}/photo`],
      ['PUT', `/products/${product.id}/photo`, JPEG, { 'content-type': 'image/jpeg' }],
      ['DELETE', `/products/${product.id}/photo`],
      ['POST', `/products/${product.id}/restore`],
      ['PATCH', `/categories/${categoryA}`, { name: 'Hijacked' }],
      ['DELETE', `/categories/${categoryA}`],
    ];
    for (const [method, url, body, headers] of probes) {
      const res = await req(method as 'GET', url, b.owner, body, headers);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }

    // B sends A's product id in a bulk add: refused, and A's product is untouched
    const clash = await req('POST', '/products/from-catalogue', b.owner, {
      items: [{ templateKey: 'garri-white', id: product.id }],
    });
    expect(clash.statusCode).toBe(409);
    const intact = (await req('GET', `/products/${product.id}`, a.owner)).json<ProductBody>();
    expect(intact.name).toBe('Secret recipe flour');
    expect(intact.photo).not.toBeNull();
    expect(
      (await req('GET', `/products/${product.id}/photo`, a.owner)).rawPayload.equals(JPEG),
    ).toBe(true);
    expect((await req('GET', '/categories', a.owner)).json<{ name: string }[]>()[0]?.name).toBe(
      'Private',
    );

    // storage keys are scoped by business, so one business's photo cannot be another's file
    const rows = await ownerQuery<{ photo_key: string }>(
      'SELECT photo_key FROM product WHERE id = $1',
      [product.id],
    );
    expect(rows[0]?.photo_key.startsWith(`${a.t.businessId}/`)).toBe(true);
    const bExtra = await addProduct(b.owner);
    await upload(b.owner, bExtra.id, PNG, 'image/png');
    const other = await ownerQuery<{ photo_key: string }>(
      'SELECT photo_key FROM product WHERE id = $1',
      [bExtra.id],
    );
    expect(other[0]?.photo_key.startsWith(`${b.t.businessId}/`)).toBe(true);
  });

  const upload = (token: string, id: string, data: Buffer, type = 'image/jpeg') =>
    req('PUT', `/products/${id}/photo`, token, data, { 'content-type': type });
});
