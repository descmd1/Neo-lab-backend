import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

/**
 * Database-level invariants. The owner connection is a superuser (bypasses row-level security),
 * so these tests exercise the constraints themselves; the RLS tests at the bottom use the
 * runtime role instead.
 */

const HASH = 'h'.repeat(40);
let db: TestDatabase;
let c: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase({ migrate: true });
  c = await db.ownerClient();
});
afterAll(async () => {
  await c.end();
  await db.drop();
});

interface Tenant {
  businessId: string;
  userId: string;
  deviceId: string;
}

let counter = 0;
async function makeBusiness(currency = 'NGN'): Promise<Tenant> {
  counter += 1;
  const businessId = randomUUID();
  const userId = randomUUID();
  const deviceId = randomUUID();
  await c.query(
    `INSERT INTO business (id, name, currency, timezone) VALUES ($1, $2, $3, 'Africa/Lagos')`,
    [businessId, `Shop ${counter}`, currency],
  );
  await c.query(
    `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash)
     VALUES ($1, $2, 'owner', 'Owner', $3, $4)`,
    [userId, businessId, `owner${counter}@example.com`, HASH],
  );
  await c.query(`INSERT INTO device (id, business_id, user_id) VALUES ($1, $2, $3)`, [
    deviceId,
    businessId,
    userId,
  ]);
  return { businessId, userId, deviceId };
}

async function makeProduct(
  t: Tenant,
  name = 'Garri',
  extra: Record<string, string | null> = {},
): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO product (id, business_id, name, sku, barcode) VALUES ($1, $2, $3, $4, $5)`,
    [id, t.businessId, name, extra.sku ?? null, extra.barcode ?? null],
  );
  return id;
}

let seq = 0;
async function makeEvent(
  t: Tenant,
  type: string,
  productId: string | null,
  overrides: { clientEventId?: string; seq?: number; payload?: string } = {},
): Promise<string> {
  seq += 1;
  const id = randomUUID();
  await c.query(
    `INSERT INTO stock_event (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9)`,
    [
      id,
      t.businessId,
      overrides.clientEventId ?? randomUUID(),
      t.deviceId,
      t.userId,
      type,
      productId,
      overrides.payload ?? '{}',
      overrides.seq ?? seq,
    ],
  );
  return id;
}

async function makeBatch(
  t: Tenant,
  productId: string,
  eventId: string,
  o: { currency?: string; cost?: string; qty?: string; supplierId?: string | null } = {},
): Promise<void> {
  await c.query(
    `INSERT INTO batch (business_id, product_id, supplier_id, stock_in_event_id, received_qty, total_cost_minor, currency, expiry_date, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '2027-03-01', now())`,
    [
      t.businessId,
      productId,
      o.supplierId ?? null,
      eventId,
      o.qty ?? '50',
      o.cost ?? '4500000',
      o.currency ?? 'NGN',
    ],
  );
}

/** Resolves to the SQLSTATE of the failure, or 'ok' if the statement succeeded. */
async function sqlstate(text: string, values: unknown[] = []): Promise<string> {
  try {
    await c.query(text, values);
    return 'ok';
  } catch (e) {
    return (e as { code: string }).code;
  }
}

const FK = '23503';
const UNIQUE = '23505';
const CHECK = '23514';

describe('foreign keys', () => {
  it('reject rows pointing at a business that does not exist', async () => {
    expect(
      await sqlstate(`INSERT INTO product (business_id, name) VALUES ($1, 'X')`, [randomUUID()]),
    ).toBe(FK);
  });

  it('reject an event from a device or user that does not exist', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const base = `INSERT INTO stock_event (business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
                  VALUES ($1, $2, $3, $4, 'sale', $5, '{}', now(), $6)`;
    expect(
      await sqlstate(base, [t.businessId, randomUUID(), randomUUID(), t.userId, p, 9001]),
    ).toBe(FK);
    expect(
      await sqlstate(base, [t.businessId, randomUUID(), t.deviceId, randomUUID(), p, 9002]),
    ).toBe(FK);
    expect(
      await sqlstate(base, [t.businessId, randomUUID(), t.deviceId, t.userId, randomUUID(), 9003]),
    ).toBe(FK);
  });

  it('reject a business whose currency is not a supported currency', async () => {
    const ins = `INSERT INTO business (name, currency, timezone) VALUES ('X', $1, 'Africa/Lagos')`;
    expect(await sqlstate(ins, ['JPY'])).toBe(FK);
    expect(await sqlstate(ins, ['ngn'])).toBe(FK);
    expect(await sqlstate(ins, ['NGN'])).toBe('ok');
  });

  it('prevent deleting a business, product or user that is still referenced', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    await makeEvent(t, 'sale', p);
    expect(await sqlstate(`DELETE FROM product WHERE id = $1`, [p])).toBe(FK);
    expect(await sqlstate(`DELETE FROM app_user WHERE id = $1`, [t.userId])).toBe(FK);
    expect(await sqlstate(`DELETE FROM business WHERE id = $1`, [t.businessId])).toBe(FK);
  });
});

describe('cross-tenant relationships are impossible', () => {
  it('an event cannot reference another business product, device or user', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const productB = await makeProduct(b);
    await expect(makeEvent(a, 'sale', productB)).rejects.toMatchObject({ code: FK });
    const foreign = `INSERT INTO stock_event (business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
                     VALUES ($1, $2, $3, $4, 'count_started', NULL, '{}', now(), $5)`;
    expect(await sqlstate(foreign, [a.businessId, randomUUID(), b.deviceId, a.userId, 9101])).toBe(
      FK,
    );
    expect(await sqlstate(foreign, [a.businessId, randomUUID(), a.deviceId, b.userId, 9102])).toBe(
      FK,
    );
  });

  it('a product cannot use another business category; a unit cannot use another business product', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const categoryB = randomUUID();
    await c.query(`INSERT INTO category (id, business_id, name) VALUES ($1, $2, 'Grains')`, [
      categoryB,
      b.businessId,
    ]);
    expect(
      await sqlstate(
        `INSERT INTO product (business_id, category_id, name) VALUES ($1, $2, 'Rice')`,
        [a.businessId, categoryB],
      ),
    ).toBe(FK);
    const productB = await makeProduct(b);
    expect(
      await sqlstate(
        `INSERT INTO unit (business_id, product_id, label, factor, is_base) VALUES ($1, $2, 'kg', 1, true)`,
        [a.businessId, productB],
      ),
    ).toBe(FK);
  });

  it('a batch cannot use another business supplier, event or product', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const pa = await makeProduct(a);
    const pb = await makeProduct(b);
    const supplierB = randomUUID();
    await c.query(`INSERT INTO supplier (id, business_id, name) VALUES ($1, $2, 'Lagos Foods')`, [
      supplierB,
      b.businessId,
    ]);
    const ea = await makeEvent(a, 'stock_in', pa);
    await expect(makeBatch(a, pa, ea, { supplierId: supplierB })).rejects.toMatchObject({
      code: FK,
    });
    const eb = await makeEvent(b, 'stock_in', pb);
    await expect(makeBatch(a, pa, eb)).rejects.toMatchObject({ code: FK });
  });

  it('a count line cannot join another business session or product', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const sessionB = randomUUID();
    await c.query(
      `INSERT INTO count_session (id, business_id, scope, started_by_user_id, started_at) VALUES ($1, $2, 'full', $3, now())`,
      [sessionB, b.businessId, b.userId],
    );
    const pa = await makeProduct(a);
    expect(
      await sqlstate(
        `INSERT INTO count_line (business_id, count_session_id, product_id, counted_qty) VALUES ($1, $2, $3, 1)`,
        [a.businessId, sessionB, pa],
      ),
    ).toBe(FK);
    const sessionA = randomUUID();
    await c.query(
      `INSERT INTO count_session (id, business_id, scope, started_by_user_id, started_at) VALUES ($1, $2, 'partial', $3, now())`,
      [sessionA, a.businessId, a.userId],
    );
    expect(
      await sqlstate(
        `INSERT INTO count_line (business_id, count_session_id, product_id, counted_qty) VALUES ($1, $2, $3, 1)`,
        [a.businessId, sessionA, await makeProduct(b)],
      ),
    ).toBe(FK);
  });
});

describe('batch relationships and money', () => {
  it('must come from a stock_in event of the same product, in the business currency', async () => {
    const t = await makeBusiness('NGN');
    const p = await makeProduct(t, 'Egusi');
    const other = await makeProduct(t, 'Ogbono');
    const good = await makeEvent(t, 'stock_in', p);
    const sale = await makeEvent(t, 'sale', p);
    const forOther = await makeEvent(t, 'stock_in', other);

    await expect(makeBatch(t, p, good)).resolves.toBeUndefined();
    await expect(makeBatch(t, p, sale)).rejects.toMatchObject({ code: FK }); // event is not a stock_in
    await expect(makeBatch(t, p, forOther)).rejects.toMatchObject({ code: FK }); // event is for another product
    const e2 = await makeEvent(t, 'stock_in', p);
    await expect(makeBatch(t, p, e2, { currency: 'USD' })).rejects.toMatchObject({ code: FK }); // not the business currency
  });

  it('allows only one batch per stock_in event', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const e = await makeEvent(t, 'stock_in', p);
    await makeBatch(t, p, e);
    await expect(makeBatch(t, p, e)).rejects.toMatchObject({ code: UNIQUE });
  });

  it('rejects negative, fractional-currency-unit and overflowing money', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const e1 = await makeEvent(t, 'stock_in', p);
    await expect(makeBatch(t, p, e1, { cost: '-1' })).rejects.toMatchObject({ code: CHECK });
    const e2 = await makeEvent(t, 'stock_in', p);
    await expect(makeBatch(t, p, e2, { cost: '9223372036854775808' })).rejects.toMatchObject({
      code: '22003',
    });
    const e3 = await makeEvent(t, 'stock_in', p);
    await expect(makeBatch(t, p, e3, { cost: '0' })).resolves.toBeUndefined(); // free stock is valid
    const e4 = await makeEvent(t, 'stock_in', p);
    await expect(makeBatch(t, p, e4, { cost: '9223372036854775807' })).resolves.toBeUndefined();
  });

  it('rejects a non-positive received quantity', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    for (const qty of ['0', '-5']) {
      const e = await makeEvent(t, 'stock_in', p);
      await expect(makeBatch(t, p, e, { qty })).rejects.toMatchObject({ code: CHECK });
    }
  });

  it('stores money as bigint and quantities as numeric(20,6)', async () => {
    const r = await c.query<{
      column_name: string;
      data_type: string;
      numeric_precision: number | null;
      numeric_scale: number | null;
    }>(
      `SELECT column_name, data_type, numeric_precision, numeric_scale FROM information_schema.columns
       WHERE table_schema = 'public' AND (column_name LIKE '%\\_minor' OR column_name IN ('received_qty','counted_qty','counted_base','expected_base','factor','reorder_level'))
       ORDER BY table_name, column_name`,
    );
    const money = r.rows.filter((x) => x.column_name.endsWith('_minor'));
    expect(money.map((x) => x.column_name).sort()).toEqual([
      'default_price_minor',
      'total_cost_minor',
    ]);
    expect(money.every((x) => x.data_type === 'bigint')).toBe(true);
    const qty = r.rows.filter((x) => !x.column_name.endsWith('_minor'));
    // count_line.counted_qty, unit.factor, product.reorder_level, batch.received_qty, and the three
    // count_review_line quantities (0009, DEF-028)
    expect(qty).toHaveLength(7);
    expect(
      qty.every(
        (x) => x.data_type === 'numeric' && x.numeric_precision === 20 && x.numeric_scale === 6,
      ),
    ).toBe(true);
    const floats = await c.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND data_type IN ('real','double precision','money')`,
    );
    expect(floats.rowCount).toBe(0);
  });

  it('keeps pricing and quantity checks on products and units', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const unit = (factor: string, base: boolean, price: string | null, label: string) =>
      sqlstate(
        `INSERT INTO unit (business_id, product_id, label, factor, is_base, default_price_minor) VALUES ($1, $2, $3, $4, $5, $6)`,
        [t.businessId, p, label, factor, base, price],
      );
    expect(await unit('0', false, null, 'bad0')).toBe(CHECK);
    expect(await unit('-1', false, null, 'badneg')).toBe(CHECK);
    expect(await unit('2', true, null, 'badbase')).toBe(CHECK); // the base unit is always factor 1
    expect(await unit('4', false, '-100', 'badprice')).toBe(CHECK);
    expect(await unit('1', true, '25000', 'kg')).toBe('ok');
    expect(await unit('0.227272', false, '5000', 'cup')).toBe('ok');
    expect(await sqlstate(`UPDATE product SET reorder_level = -1 WHERE id = $1`, [p])).toBe(CHECK);
    expect(await sqlstate(`UPDATE product SET reorder_level = 12.5 WHERE id = $1`, [p])).toBe('ok');
  });
});

describe('duplicate scoped identifiers', () => {
  it('SKU and barcode are unique within a business but reusable across businesses', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    await makeProduct(a, 'Garri white', { sku: 'GAR-1', barcode: '5000000000001' });
    await expect(makeProduct(a, 'Garri yellow', { sku: 'GAR-1' })).rejects.toMatchObject({
      code: UNIQUE,
    });
    await expect(makeProduct(a, 'Garri red', { barcode: '5000000000001' })).rejects.toMatchObject({
      code: UNIQUE,
    });
    await expect(
      makeProduct(b, 'Garri white', { sku: 'GAR-1', barcode: '5000000000001' }),
    ).resolves.toBeTypeOf('string');
    // optional: any number of products without a SKU
    await makeProduct(a, 'No sku 1');
    await makeProduct(a, 'No sku 2');
  });

  it('rejects blank or untrimmed SKU and empty names', async () => {
    const t = await makeBusiness();
    const ins = `INSERT INTO product (business_id, name, sku) VALUES ($1, $2, $3)`;
    expect(await sqlstate(ins, [t.businessId, 'ok', ' padded '])).toBe(CHECK);
    expect(await sqlstate(ins, [t.businessId, 'ok', ''])).toBe(CHECK);
    expect(await sqlstate(ins, [t.businessId, '   ', null])).toBe(CHECK);
    expect(await sqlstate(ins, [t.businessId, 'x'.repeat(201), null])).toBe(CHECK);
  });

  it('supplier and category names are unique per business, ignoring case', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const sup = (t: Tenant, n: string) =>
      sqlstate(`INSERT INTO supplier (business_id, name) VALUES ($1, $2)`, [t.businessId, n]);
    const cat = (t: Tenant, n: string) =>
      sqlstate(`INSERT INTO category (business_id, name) VALUES ($1, $2)`, [t.businessId, n]);
    expect(await sup(a, 'Lagos Foods')).toBe('ok');
    expect(await sup(a, 'lagos foods')).toBe(UNIQUE);
    expect(await sup(b, 'Lagos Foods')).toBe('ok');
    expect(await cat(a, 'Grains')).toBe('ok');
    expect(await cat(a, 'GRAINS')).toBe(UNIQUE);
    expect(await cat(b, 'Grains')).toBe('ok');
  });

  it('client_event_id is unique per business (idempotency key); the same id may exist in another business', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const pa = await makeProduct(a);
    const pb = await makeProduct(b);
    const key = randomUUID();
    await makeEvent(a, 'sale', pa, { clientEventId: key });
    await expect(makeEvent(a, 'sale', pa, { clientEventId: key })).rejects.toMatchObject({
      code: UNIQUE,
    });
    await expect(makeEvent(b, 'sale', pb, { clientEventId: key })).resolves.toBeTypeOf('string');
  });

  it('seq is unique per business and must be positive', async () => {
    const a = await makeBusiness();
    const pa = await makeProduct(a);
    await makeEvent(a, 'sale', pa, { seq: 777 });
    await expect(makeEvent(a, 'sale', pa, { seq: 777 })).rejects.toMatchObject({ code: UNIQUE });
    await expect(makeEvent(a, 'sale', pa, { seq: 0 })).rejects.toMatchObject({ code: CHECK });
    await expect(makeEvent(a, 'sale', pa, { seq: -3 })).rejects.toMatchObject({ code: CHECK });
  });

  it('login identities are unique system-wide and there is exactly one owner per business', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const user = (t: Tenant, role: string, email: string | null, phone: string | null) =>
      sqlstate(
        `INSERT INTO app_user (business_id, role, display_name, email, phone, password_hash) VALUES ($1, $2, 'U', $3, $4, $5)`,
        [t.businessId, role, email, phone, HASH],
      );
    expect(await user(a, 'manager', 'm1@example.com', null)).toBe('ok');
    expect(await user(b, 'manager', 'm1@example.com', null)).toBe(UNIQUE); // email is global
    expect(await user(a, 'attendant', null, '+2348012345678')).toBe('ok');
    expect(await user(b, 'attendant', null, '+2348012345678')).toBe(UNIQUE); // phone is global
    expect(await user(a, 'owner', 'second-owner@example.com', null)).toBe(UNIQUE); // one owner
    expect(await user(a, 'attendant', 'a2@example.com', null)).toBe('ok'); // many attendants fine
  });

  it('allows one active base unit and unique active labels per product', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const u = (label: string, factor: string, base: boolean, active = true) =>
      sqlstate(
        `INSERT INTO unit (business_id, product_id, label, factor, is_base, active) VALUES ($1, $2, $3, $4, $5, $6)`,
        [t.businessId, p, label, factor, base, active],
      );
    expect(await u('kg', '1', true)).toBe('ok');
    expect(await u('cup', '4', true)).toBe(CHECK); // base unit factor must be 1
    expect(await u('g', '1', true)).toBe(UNIQUE); // second active base
    expect(await u('KG', '1', false)).toBe(UNIQUE); // label clash, case-insensitive
    expect(await u('kg', '1', false, false)).toBe('ok'); // deactivated history rows may repeat a label
    expect(await u('bag', '50', false)).toBe('ok');
  });

  it('the same unit label on two products is independent (no global unit table)', async () => {
    const t = await makeBusiness();
    const garri = await makeProduct(t, 'Garri');
    const rice = await makeProduct(t, 'Rice');
    const cup = (p: string, factor: string) =>
      sqlstate(
        `INSERT INTO unit (business_id, product_id, label, factor) VALUES ($1, $2, 'cup', $3)`,
        [t.businessId, p, factor],
      );
    expect(await cup(garri, '0.25')).toBe('ok');
    expect(await cup(rice, '0.18')).toBe('ok');
    const r = await c.query<{ factor: string }>(
      `SELECT factor::text FROM unit WHERE label = 'cup' AND business_id = $1 ORDER BY factor`,
      [t.businessId],
    );
    expect(r.rows.map((x) => x.factor)).toEqual(['0.180000', '0.250000']);
  });

  it('a count line is unique per session and product', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const s = randomUUID();
    await c.query(
      `INSERT INTO count_session (id, business_id, scope, started_by_user_id, started_at) VALUES ($1, $2, 'full', $3, now())`,
      [s, t.businessId, t.userId],
    );
    const line = () =>
      sqlstate(
        `INSERT INTO count_line (business_id, count_session_id, product_id, counted_qty) VALUES ($1, $2, $3, 3.5)`,
        [t.businessId, s, p],
      );
    expect(await line()).toBe('ok');
    expect(await line()).toBe(UNIQUE);
  });
});

describe('row-level value invariants', () => {
  it('validates business name and timezone', async () => {
    const ins = `INSERT INTO business (name, currency, timezone) VALUES ($1, 'GBP', $2)`;
    expect(await sqlstate(ins, ['Shop', 'Europe/London'])).toBe('ok');
    expect(await sqlstate(ins, ['Shop', 'Mars/Phobos'])).toBe(CHECK);
    expect(await sqlstate(ins, ['Shop', ''])).toBe(CHECK);
    expect(await sqlstate(ins, ['  ', 'Europe/London'])).toBe(CHECK);
    const t = await makeBusiness();
    expect(
      await sqlstate(`UPDATE business SET timezone = 'Nowhere/City' WHERE id = $1`, [t.businessId]),
    ).toBe(CHECK);
  });

  it('validates user identity fields', async () => {
    const t = await makeBusiness();
    const ins = (
      email: string | null,
      phone: string | null,
      hash = HASH,
      status = 'active',
      deactivated: string | null = null,
    ) =>
      sqlstate(
        `INSERT INTO app_user (business_id, role, display_name, email, phone, password_hash, status, deactivated_at)
         VALUES ($1, 'attendant', 'U', $2, $3, $4, $5, $6)`,
        [t.businessId, email, phone, hash, status, deactivated],
      );
    expect(await ins(null, null)).toBe(CHECK); // needs a login identity
    expect(await ins('Upper@Example.com', null)).toBe(CHECK); // emails are stored normalised
    expect(await ins('no-at-sign', null)).toBe(CHECK);
    expect(await ins(null, '08012345678')).toBe(CHECK); // E.164 only
    expect(await ins(null, '+0123456789')).toBe(CHECK);
    expect(await ins('x1@example.com', null, 'short')).toBe(CHECK);
    expect(await ins('x2@example.com', null, HASH, 'deactivated', null)).toBe(CHECK); // status/timestamp agree
    expect(await ins('x3@example.com', null, HASH, 'active', '2026-12-01T00:00:00Z')).toBe(CHECK);
    expect(await ins('x4@example.com', null, HASH, 'deactivated', '2026-12-01T00:00:00Z')).toBe(
      'ok',
    );
    expect(
      await sqlstate(
        `INSERT INTO app_user (business_id, role, display_name, email, password_hash) VALUES ($1, 'superadmin', 'U', 'r@example.com', $2)`,
        [t.businessId, HASH],
      ),
    ).toBe(CHECK);
  });

  it('validates stock_event shape: type, payload object, product requirement', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    await expect(makeEvent(t, 'teleport', p)).rejects.toMatchObject({ code: CHECK });
    await expect(makeEvent(t, 'sale', p, { payload: '[1,2]' })).rejects.toMatchObject({
      code: CHECK,
    });
    await expect(makeEvent(t, 'sale', p, { payload: '"text"' })).rejects.toMatchObject({
      code: CHECK,
    });
    await expect(makeEvent(t, 'sale', null)).rejects.toMatchObject({ code: CHECK }); // a sale needs a product
    await expect(makeEvent(t, 'count_started', null)).resolves.toBeTypeOf('string');
  });

  it('a compensating event may reference an event of its own business only', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const pa = await makeProduct(a);
    const pb = await makeProduct(b);
    const original = await makeEvent(a, 'sale', pa);
    const foreignOriginal = await makeEvent(b, 'sale', pb);
    const ins = (t: Tenant, p: string, reverses: string) =>
      sqlstate(
        `INSERT INTO stock_event (business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq, reverses_event_id)
         VALUES ($1, $2, $3, $4, 'adjustment', $5, '{}', now(), $6, $7)`,
        [t.businessId, randomUUID(), t.deviceId, t.userId, p, (seq += 1), reverses],
      );
    expect(await ins(a, pa, original)).toBe('ok');
    expect(await ins(a, pa, foreignOriginal)).toBe(FK);
  });

  it('validates count session state and quantities', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const sess = (status: string, submittedAt: string | null, startedAt = '2026-12-01T10:00:00Z') =>
      sqlstate(
        `INSERT INTO count_session (business_id, scope, status, started_by_user_id, started_at, submitted_at) VALUES ($1, 'full', $2, $3, $4, $5)`,
        [t.businessId, status, t.userId, startedAt, submittedAt],
      );
    expect(await sess('open', null)).toBe('ok');
    expect(await sess('submitted', null)).toBe(CHECK);
    expect(await sess('open', '2026-12-01T11:00:00Z')).toBe(CHECK);
    expect(await sess('submitted', '2026-12-01T09:00:00Z')).toBe(CHECK); // cannot end before it started
    expect(await sess('submitted', '2026-12-01T11:00:00Z')).toBe('ok');
    expect(await sess('paused', null)).toBe(CHECK);
    const s = randomUUID();
    await c.query(
      `INSERT INTO count_session (id, business_id, scope, started_by_user_id, started_at) VALUES ($1, $2, 'partial', $3, now())`,
      [s, t.businessId, t.userId],
    );
    expect(
      await sqlstate(
        `INSERT INTO count_line (business_id, count_session_id, product_id, counted_qty) VALUES ($1, $2, $3, -1)`,
        [t.businessId, s, p],
      ),
    ).toBe(CHECK);
    expect(
      await sqlstate(
        `INSERT INTO count_line (business_id, count_session_id, product_id, counted_qty) VALUES ($1, $2, $3, 0)`,
        [t.businessId, s, p],
      ),
    ).toBe('ok'); // counting zero is valid
  });

  it('business_id can never be changed on an existing row', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const p = await makeProduct(a);
    expect(
      await sqlstate(`UPDATE product SET business_id = $1 WHERE id = $2`, [b.businessId, p]),
    ).toBe(CHECK);
    expect(
      await sqlstate(`UPDATE app_user SET business_id = $1 WHERE id = $2`, [
        b.businessId,
        a.userId,
      ]),
    ).toBe(CHECK);
  });

  it('business currency is changeable only while there is no stock history', async () => {
    const fresh = await makeBusiness('NGN');
    expect(
      await sqlstate(`UPDATE business SET currency = 'GHS' WHERE id = $1`, [fresh.businessId]),
    ).toBe('ok');
    const used = await makeBusiness('NGN');
    await makeEvent(used, 'count_started', null);
    expect(
      await sqlstate(`UPDATE business SET currency = 'GBP' WHERE id = $1`, [used.businessId]),
    ).toBe(CHECK);
    expect(
      await sqlstate(`UPDATE business SET name = 'Renamed' WHERE id = $1`, [used.businessId]),
    ).toBe('ok');
  });

  it('creates the per-business sync counter automatically', async () => {
    const t = await makeBusiness();
    const r = await c.query<{ last_seq: string; last_change_seq: string }>(
      `SELECT last_seq::text, last_change_seq::text FROM sync_state WHERE business_id = $1`,
      [t.businessId],
    );
    expect(r.rows).toEqual([{ last_seq: '0', last_change_seq: '0' }]);
    expect(
      await sqlstate(`UPDATE sync_state SET last_seq = -1 WHERE business_id = $1`, [t.businessId]),
    ).toBe(CHECK);
  });

  it('stores all timestamps as timestamptz and expiry as a plain date', async () => {
    const r = await c.query<{ table_name: string; column_name: string; data_type: string }>(`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND (column_name LIKE '%\\_at' OR column_name = 'expiry_date')`);
    expect(r.rows.length).toBeGreaterThan(10);
    for (const row of r.rows) {
      // calendar dates (no time, no zone): batch expiry and a purchase order's expected day
      const calendar = ['expiry_date', 'expected_at'].includes(row.column_name);
      const expected = calendar ? 'date' : 'timestamp with time zone';
      expect(row.data_type, `${row.table_name}.${row.column_name}`).toBe(expected);
    }
  });

  it('a date-only expiry round-trips without any timezone shift', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const e = await makeEvent(t, 'stock_in', p);
    await c.query(`SET TIME ZONE 'Pacific/Kiritimati'`); // UTC+14: would shift a naive timestamp
    await makeBatch(t, p, e);
    const r = await c.query<{ expiry_date: Date; as_text: string }>(
      `SELECT expiry_date, expiry_date::text AS as_text FROM batch WHERE business_id = $1`,
      [t.businessId],
    );
    await c.query(`RESET TIME ZONE`);
    expect(r.rows[0]?.as_text).toBe('2027-03-01');
  });
});

describe('append-only stock events', () => {
  it('cannot be updated, deleted or truncated, even by the owner', async () => {
    const t = await makeBusiness();
    const p = await makeProduct(t);
    const id = await makeEvent(t, 'sale', p);
    expect(await sqlstate(`UPDATE stock_event SET payload = '{"x":1}' WHERE id = $1`, [id])).toBe(
      'AF001',
    );
    expect(await sqlstate(`DELETE FROM stock_event WHERE id = $1`, [id])).toBe('AF001');
    // plain TRUNCATE is stopped earlier by the foreign keys that point at the table; CASCADE
    // gets past that check and is stopped by the append-only trigger
    expect(await sqlstate(`TRUNCATE stock_event`)).toBe('0A000');
    expect(await sqlstate(`TRUNCATE stock_event CASCADE`)).toBe('AF001');
    const r = await c.query(`SELECT payload FROM stock_event WHERE id = $1`, [id]);
    expect(r.rows[0]).toEqual({ payload: {} });
  });
});

describe('tenant isolation (row-level security, runtime role)', () => {
  it('shows a connection nothing until a business is selected', async () => {
    const a = await makeBusiness();
    await makeProduct(a, 'Hidden');
    const app = await db.appClient();
    try {
      expect((await app.query('SELECT 1 FROM product')).rowCount).toBe(0);
      expect((await app.query('SELECT 1 FROM stock_event')).rowCount).toBe(0);
      expect((await app.query('SELECT 1 FROM business')).rowCount).toBe(0);
    } finally {
      await app.end();
    }
  });

  it('shows only the selected business rows and refuses to write into another', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const pa = await makeProduct(a, 'A-only');
    const pb = await makeProduct(b, 'B-only');
    const app = await db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
      const seen = await app.query<{ name: string }>('SELECT name FROM product ORDER BY name');
      expect(seen.rows.map((r) => r.name)).toEqual(expect.arrayContaining(['A-only']));
      expect(seen.rows.some((r) => r.name === 'B-only')).toBe(false);
      expect((await app.query('SELECT 1 FROM product WHERE id = $1', [pb])).rowCount).toBe(0);
      expect(
        (await app.query('UPDATE product SET name = $2 WHERE id = $1', [pb, 'hacked'])).rowCount,
      ).toBe(0);
      expect((await app.query('DELETE FROM product WHERE id = $1', [pb])).rowCount).toBe(0);
      expect(
        (await app.query('UPDATE product SET name = $2 WHERE id = $1', [pa, 'A-renamed'])).rowCount,
      ).toBe(1);
      await app.query('SAVEPOINT x');
      await expect(
        app.query(`INSERT INTO product (business_id, name) VALUES ($1, 'planted')`, [b.businessId]),
      ).rejects.toMatchObject({ code: '42501' });
      await app.query('ROLLBACK TO SAVEPOINT x');
      await app.query('COMMIT');
    } finally {
      await app.end();
    }
    const check = await c.query('SELECT name FROM product WHERE id = $1', [pb]);
    expect(check.rows[0]).toEqual({ name: 'B-only' });
  });

  it('the selected business does not leak through events, batches, users or devices either', async () => {
    const a = await makeBusiness();
    const b = await makeBusiness();
    const pb = await makeProduct(b);
    await makeEvent(b, 'sale', pb);
    const app = await db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
      for (const table of [
        'stock_event',
        'batch',
        'app_user',
        'device',
        'supplier',
        'category',
        'count_session',
        'count_line',
        'unit',
        'sync_state',
      ]) {
        const r = await app.query<{ business_id: string }>(`SELECT business_id FROM ${table}`);
        expect(
          r.rows.every((x) => x.business_id === a.businessId),
          table,
        ).toBe(true);
      }
      expect((await app.query('SELECT 1 FROM business')).rowCount).toBe(1);
      await app.query('COMMIT');
    } finally {
      await app.end();
    }
  });

  it('a business can be registered under its own id, but not under someone elses', async () => {
    const app = await db.appClient();
    try {
      const mine = randomUUID();
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [mine]);
      const ins = await app.query<{ id: string }>(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'New shop', 'GHS', 'Africa/Accra') RETURNING id`,
        [mine],
      );
      expect(ins.rows[0]?.id).toBe(mine);
      expect(
        (await app.query('SELECT 1 FROM sync_state WHERE business_id = $1', [mine])).rowCount,
      ).toBe(1);
      await app.query('SAVEPOINT x');
      await expect(
        app.query(
          `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Impostor', 'GHS', 'Africa/Accra')`,
          [randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await app.query('ROLLBACK TO SAVEPOINT x');
      await app.query('COMMIT');
    } finally {
      await app.end();
    }
  });

  it('the setting is transaction-local: it does not leak to the next use of a pooled connection', async () => {
    const a = await makeBusiness();
    await makeProduct(a, 'leak-check');
    const app = await db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', $1, true)`, [a.businessId]);
      expect((await app.query('SELECT 1 FROM product')).rowCount).toBeGreaterThan(0);
      await app.query('COMMIT');
      expect((await app.query('SELECT 1 FROM product')).rowCount).toBe(0);
    } finally {
      await app.end();
    }
  });

  it('a garbage business setting matches nothing rather than everything', async () => {
    const a = await makeBusiness();
    await makeProduct(a);
    const app = await db.appClient();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.business_id', '', true)`);
      expect((await app.query('SELECT 1 FROM product')).rowCount).toBe(0);
      await app.query('COMMIT');
    } finally {
      await app.end();
    }
  });
});
