import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Tenant } from '../support/api.js';

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface ErrorBody {
  code: string;
  details?: { field: string; rule: string }[];
}
interface UnitInput {
  id: string;
  name: string;
  factor: number;
  isBase: boolean;
  isDefaultSale: boolean;
  allowFraction: boolean;
  sellPriceMinor?: number;
}
interface UnitView {
  id: string;
  name: string;
  factor: string;
  isBase: boolean;
  sellPriceMinor?: number;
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

const unit = (name: string, factor: number, extra: Partial<UnitInput> = {}): UnitInput => ({
  id: randomUUID(),
  name,
  factor,
  isBase: factor === 1 && name === 'kg',
  isDefaultSale: false,
  allowFraction: true,
  ...extra,
});

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** A shop with garri (kg base, cup 0.25) and one recorded sale of 4 cups. */
async function shopWithSale(): Promise<{
  t: Tenant;
  token: string;
  productId: string;
  kg: UnitInput;
  cup: UnitInput;
  bucket: UnitInput;
  saleId: string;
}> {
  const t = await api.register();
  const token = t.owner.accessToken;
  const productId = randomUUID();
  const kg = unit('kg', 1);
  const cup = unit('cup', 0.25, { allowFraction: false, sellPriceMinor: 25000 });
  const bucket = unit('bucket', 4); // never used by an event
  const created = await req('POST', '/products', token, {
    id: productId,
    name: 'Garri',
    category: '',
    reorderLevelBase: 0,
    isFavourite: false,
    units: [kg, cup, bucket],
  });
  expect(created.statusCode, created.body).toBe(204);
  const saleId = randomUUID();
  const pushed = await req('POST', '/sync/events', token, {
    events: [
      {
        id: saleId,
        type: 'sale',
        productId,
        occurredAt: new Date().toISOString(),
        payload: { unitId: cup.id, qty: 4, qtyBase: 1, unitPriceMinor: 25000, totalMinor: 100000 },
      },
    ],
  });
  expect(pushed.statusCode, pushed.body).toBe(200);
  expect(pushed.json<{ accepted: unknown[] }>().accepted).toHaveLength(1);
  return { t, token, productId, kg, cup, bucket, saleId };
}

const put = (token: string, productId: string, units: UnitInput[]) =>
  req('PUT', `/products/${productId}/units`, token, units);

describe('a unit that stock events use keeps its conversion factor (D-054)', () => {
  it('refuses a different factor with 409, names the unit, and changes nothing', async () => {
    const s = await shopWithSale();
    const res = await put(s.token, s.productId, [s.kg, { ...s.cup, factor: 0.3 }, s.bucket]);
    expect(res.statusCode, res.body).toBe(409);
    const body = res.json<ErrorBody>();
    expect(body.code).toBe('conflict');
    expect(body.details).toEqual([
      expect.objectContaining({ field: `units.${s.cup.id}`, rule: 'unit_in_use' }),
    ]);
    const rows = await ownerQuery<{ factor: string; active: boolean }>(
      'SELECT factor, active FROM unit WHERE id = $1',
      [s.cup.id],
    );
    expect(rows).toEqual([{ factor: '0.250000', active: true }]);
    // the refusal is atomic: nothing else in the request was applied either
    const others = await ownerQuery<{ id: string; active: boolean }>(
      'SELECT id, active FROM unit WHERE product_id = $1',
      [s.productId],
    );
    expect(others.every((u) => u.active)).toBe(true);
  });

  it('refuses turning a used unit into, or out of, the base unit', async () => {
    const s = await shopWithSale();
    const res = await put(s.token, s.productId, [
      { ...s.kg, isBase: false },
      { ...s.cup, factor: 1, isBase: true },
      s.bucket,
    ]);
    expect(res.statusCode, res.body).toBe(409);
  });

  it('still allows what does not change history: name, price and the sale and fraction flags', async () => {
    const s = await shopWithSale();
    const res = await put(s.token, s.productId, [
      s.kg,
      {
        ...s.cup,
        name: 'small cup',
        sellPriceMinor: 30000,
        isDefaultSale: true,
        allowFraction: true,
      },
      s.bucket,
    ]);
    expect(res.statusCode, res.body).toBe(204);
    const units = (await req('GET', `/products/${s.productId}/units`, s.token)).json<UnitView[]>();
    const cup = units.find((u) => u.id === s.cup.id);
    expect(cup).toMatchObject({ name: 'small cup', factor: '0.25', sellPriceMinor: 30000 });
  });

  it('allows a new unit with the new factor and keeps the old one, inactive, with its old factor', async () => {
    const s = await shopWithSale();
    const bigCup = unit('cup', 0.3, { allowFraction: false, sellPriceMinor: 30000 });
    // the old cup is left out: it is deactivated, not edited; the new cup takes the name
    const res = await put(s.token, s.productId, [s.kg, bigCup, s.bucket]);
    expect(res.statusCode, res.body).toBe(204);

    const active = (await req('GET', `/products/${s.productId}/units`, s.token)).json<UnitView[]>();
    expect(active.map((u) => [u.name, u.factor])).toEqual([
      ['cup', '0.3'],
      ['kg', '1'],
      ['bucket', '4'],
    ]);
    const old = await ownerQuery<{ factor: string; active: boolean }>(
      'SELECT factor, active FROM unit WHERE id = $1',
      [s.cup.id],
    );
    expect(old).toEqual([{ factor: '0.250000', active: false }]); // history converts as it did
    // the recorded sale is untouched and still points at the old unit
    const sale = await ownerQuery<{ payload: { unitId: string; qtyBase: number } }>(
      'SELECT payload FROM stock_event WHERE id = $1',
      [s.saleId],
    );
    expect(sale[0]?.payload).toMatchObject({ unitId: s.cup.id, qtyBase: 1 });
  });

  it('lets the factor of a unit nothing refers to change freely', async () => {
    const s = await shopWithSale();
    const res = await put(s.token, s.productId, [s.kg, s.cup, { ...s.bucket, factor: 5 }]);
    expect(res.statusCode, res.body).toBe(204);
    const rows = await ownerQuery<{ factor: string }>('SELECT factor FROM unit WHERE id = $1', [
      s.bucket.id,
    ]);
    expect(rows[0]?.factor).toBe('5.000000');
  });

  it('refuses re-sending the same factor only when it differs after rounding to six places', async () => {
    const s = await shopWithSale();
    // 0.25 written with float noise below the sixth place is the same stored value
    const same = await put(s.token, s.productId, [
      s.kg,
      { ...s.cup, factor: 0.2500000001 },
      s.bucket,
    ]);
    expect(same.statusCode, same.body).toBe(204);
    const changed = await put(s.token, s.productId, [
      s.kg,
      { ...s.cup, factor: 0.250001 },
      s.bucket,
    ]);
    expect(changed.statusCode, changed.body).toBe(409);
  });

  it('is enforced by the database too, not only by the API', async () => {
    const s = await shopWithSale();
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [s.t.businessId]);
      await expect(
        c.query('UPDATE unit SET factor = 0.3 WHERE id = $1', [s.cup.id]),
      ).rejects.toMatchObject({ code: 'AF001' });
      await c.query('ROLLBACK');

      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [s.t.businessId]);
      await expect(
        c.query('UPDATE unit SET is_base = true, factor = 1 WHERE id = $1', [s.cup.id]),
      ).rejects.toMatchObject({ code: 'AF001' });
      await c.query('ROLLBACK');

      // an unused unit, and a harmless column of a used one, are fine
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [s.t.businessId]);
      await c.query('UPDATE unit SET factor = 6 WHERE id = $1', [s.bucket.id]);
      await c.query(`UPDATE unit SET label = 'renamed' WHERE id = $1`, [s.cup.id]);
      await c.query('UPDATE unit SET factor = factor WHERE id = $1', [s.cup.id]); // same value
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
  });

  it('applies per business: another shop with the same unit name is free to change its own', async () => {
    const a = await shopWithSale();
    const b = await shopWithSale();
    const free = await put(b.token, b.productId, [b.kg, b.cup, b.bucket]);
    expect(free.statusCode).toBe(204);
    // a's unit id sent from b's token is not b's unit: nothing of a changes
    const probe = await put(b.token, b.productId, [b.kg, { ...a.cup, factor: 0.9 }, b.bucket]);
    expect([404, 409, 422]).toContain(probe.statusCode);
    const rows = await ownerQuery<{ factor: string }>('SELECT factor FROM unit WHERE id = $1', [
      a.cup.id,
    ]);
    expect(rows[0]?.factor).toBe('0.250000');
  });

  it('a unit used only by an event the server rejected is not "used"', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const productId = randomUUID();
    const kg = unit('kg', 1);
    const cup = unit('cup', 0.25);
    await req('POST', '/products', token, {
      id: productId,
      name: 'Rice',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [kg, cup],
    });
    await req('POST', '/sync/events', token, {
      events: [{ id: randomUUID(), type: 'sale', productId, payload: { unitId: cup.id } }], // invalid
    });
    const res = await put(token, productId, [kg, { ...cup, factor: 0.5 }]);
    expect(res.statusCode, res.body).toBe(204);
  });
});

describe('quantities on the new contracts are exact decimal strings (D-055)', () => {
  it('returns factors and reorder levels as strings that survive 20 significant digits', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const id = randomUUID();
    await ownerQuery(
      `INSERT INTO product (id, business_id, name, reorder_level) VALUES ($1, $2, 'Big', 12345678901234.123456)`,
      [id, t.businessId],
    );
    await ownerQuery(
      `INSERT INTO unit (business_id, product_id, label, factor, is_base) VALUES ($1, $2, 'kg', 1, true),
       ($1, $2, 'odd', 0.333333, false), ($1, $2, 'huge', 99999999999999.999999, false)`,
      [t.businessId, id],
    );
    const p = (await req('GET', `/products/${id}`, token)).json<{
      reorderLevelBase: string;
      units: UnitView[];
    }>();
    expect(p.reorderLevelBase).toBe('12345678901234.123456'); // a JS number would give ...234.123
    expect(Object.fromEntries(p.units.map((u) => [u.name, u.factor]))).toEqual({
      kg: '1',
      odd: '0.333333',
      huge: '99999999999999.999999',
    });
    expect(p.units.every((u) => typeof u.factor === 'string')).toBe(true);
    const list = (await req('GET', '/products', token)).json<{
      items: { reorderLevelBase: unknown; units: { factor: unknown }[] }[];
    }>();
    expect(list.items[0]?.reorderLevelBase).toBe('12345678901234.123456');
    expect(list.items[0]?.units.every((u) => typeof u.factor === 'string')).toBe(true);
    const units = (await req('GET', `/products/${id}/units`, token)).json<UnitView[]>();
    expect(units.map((u) => typeof u.factor)).toEqual(['string', 'string', 'string']);
  });

  it('converts exactly with large and awkward values', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const id = randomUUID();
    await ownerQuery(`INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Odd')`, [
      id,
      t.businessId,
    ]);
    await ownerQuery(
      `INSERT INTO unit (business_id, product_id, label, factor, is_base) VALUES ($1, $2, 'kg', 1, true),
       ($1, $2, 'third', 0.333333, false), ($1, $2, 'ten', 10, false)`,
      [t.businessId, id],
    );
    const conv = async (qty: string, from: string, to: string) =>
      (await req('GET', `/products/${id}/convert?qty=${qty}&from=${from}&to=${to}`, token)).json<{
        result: string;
        baseQty: string;
        qty: string;
      }>();
    // 12345678901234.123456 x 10 is exact in integers; a float would lose the last digits
    expect(await conv('12345678901234.123456', 'ten', 'kg')).toMatchObject({
      result: '123456789012341.23456',
      baseQty: '123456789012341.23456',
    });
    expect(await conv('3', 'third', 'kg')).toMatchObject({ result: '0.999999' });
    expect(await conv('0.999999', 'kg', 'third')).toMatchObject({ result: '3' });
    expect(await conv('0.1', 'kg', 'ten')).toMatchObject({ result: '0.01' });
    expect((await conv('1.50', 'kg', 'kg')).qty).toBe('1.5');
  });

  it('accepts a bulk-add reorder level only as a decimal string', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const add = (reorderLevelBase: unknown) =>
      req('POST', '/products/from-catalogue', token, {
        items: [{ templateKey: 'garri-white', id: randomUUID(), reorderLevelBase }],
      });
    const ok = await add('12.5');
    expect(ok.statusCode, ok.body).toBe(200);
    const id = ok.json<{ results: { id: string }[] }>().results[0]?.id ?? '';
    expect(
      (await req('GET', `/products/${id}`, token)).json<{ reorderLevelBase: string }>()
        .reorderLevelBase,
    ).toBe('12.5');
    for (const bad of [12.5, 0, '1.1234567', '-1', '1e3', '1,5', '', ' ', null, {}]) {
      const res = await add(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json<ErrorBody>().code).toBe('validation_failed');
    }
    // omitted means zero
    const none = await req('POST', '/products/from-catalogue', token, {
      items: [{ templateKey: 'egusi', id: randomUUID() }],
    });
    const nid = none.json<{ results: { id: string }[] }>().results[0]?.id ?? '';
    expect(
      (await req('GET', `/products/${nid}`, token)).json<{ reorderLevelBase: string }>()
        .reorderLevelBase,
    ).toBe('0');
  });

  it('keeps the existing PWA contract: numbers in, numbers still accepted', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const id = randomUUID();
    const created = await req('POST', '/products', token, {
      id,
      name: 'PWA product',
      category: '',
      reorderLevelBase: 7.5,
      isFavourite: false,
      units: [unit('kg', 1), unit('cup', 0.25)],
    });
    expect(created.statusCode, created.body).toBe(204);
    // the sync pull still speaks numbers
    const pull = await req('GET', '/sync/pull', token);
    expect(pull.statusCode).toBe(200);
    const product = pull
      .json<{
        products: { id: string; reorderLevelBase: unknown; units: { factor: unknown }[] }[];
      }>()
      .products.find((p) => p.id === id);
    expect(product?.reorderLevelBase).toBe(7.5);
    expect(product?.units.map((u) => typeof u.factor)).toEqual(['number', 'number']);
  });
});
