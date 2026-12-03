import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/platform/config/env.schema.js';
import { Database } from '../../src/platform/database/database.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

let testDb: TestDatabase;
let database: Database;

beforeAll(async () => {
  testDb = await createTestDatabase({ migrate: true });
  database = new Database(parseConfig({ APP_ENV: 'test', DATABASE_URL: testDb.appUrl }));
});
afterAll(async () => {
  await database.onApplicationShutdown();
  await testDb.drop();
});

async function registerBusiness(currency = 'NGN'): Promise<string> {
  const id = randomUUID();
  await database.withBusiness(id, (trx) =>
    trx
      .insertInto('business')
      .values({ id, name: 'Test shop', currency, timezone: 'Africa/Lagos' })
      .execute(),
  );
  return id;
}

describe('Database.withBusiness (runtime role, row-level security)', () => {
  it('scopes every query in the transaction to the business', async () => {
    const a = await registerBusiness();
    const b = await registerBusiness();
    await database.withBusiness(a, (trx) =>
      trx.insertInto('product').values({ business_id: a, name: 'Garri' }).execute(),
    );
    await database.withBusiness(b, (trx) =>
      trx.insertInto('product').values({ business_id: b, name: 'Rice' }).execute(),
    );
    const seenByA = await database.withBusiness(a, (trx) =>
      trx.selectFrom('product').select(['name', 'business_id']).execute(),
    );
    expect(seenByA).toEqual([{ name: 'Garri', business_id: a }]);
  });

  it('rejects writing a row for a different business than the one selected', async () => {
    const a = await registerBusiness();
    const b = await registerBusiness();
    await expect(
      database.withBusiness(a, (trx) =>
        trx.insertInto('product').values({ business_id: b, name: 'Planted' }).execute(),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rolls the whole transaction back when the callback throws', async () => {
    const a = await registerBusiness();
    await expect(
      database.withBusiness(a, async (trx) => {
        await trx.insertInto('product').values({ business_id: a, name: 'Temp' }).execute();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const rows = await database.withBusiness(a, (trx) =>
      trx.selectFrom('product').selectAll().execute(),
    );
    expect(rows).toEqual([]);
  });

  it('does not let a business id leak into the next transaction on a reused connection', async () => {
    const a = await registerBusiness();
    await database.withBusiness(a, (trx) =>
      trx.insertInto('product').values({ business_id: a, name: 'Mine' }).execute(),
    );
    const other = randomUUID(); // a business that has no rows
    const rows = await database.withBusiness(other, (trx) =>
      trx.selectFrom('product').selectAll().execute(),
    );
    expect(rows).toEqual([]);
  });

  it('refuses a business id that is not a UUID (no SQL string reaches set_config)', async () => {
    await expect(
      database.withBusiness("x'; drop table product; --", () => Promise.resolve()),
    ).rejects.toThrow(TypeError);
  });

  it('returns exact decimals and bigint money as strings and dates without a timezone', async () => {
    const a = await registerBusiness();
    const productId = randomUUID();
    const row = await database.withBusiness(a, async (trx) => {
      await trx
        .insertInto('product')
        .values({ id: productId, business_id: a, name: 'Palm oil', reorder_level: '12.345678' })
        .execute();
      await trx
        .insertInto('unit')
        .values({
          business_id: a,
          product_id: productId,
          label: 'jerrycan',
          factor: '25.5',
          default_price_minor: '9007199254740993', // 2^53 + 1: unsafe as a JS number
        })
        .execute();
      return trx
        .selectFrom('unit')
        .innerJoin('product', 'product.id', 'unit.product_id')
        .select(['unit.factor', 'unit.default_price_minor', 'product.reorder_level'])
        .executeTakeFirstOrThrow();
    });
    expect(row).toEqual({
      factor: '25.500000',
      default_price_minor: '9007199254740993',
      reorder_level: '12.345678',
    });

    const date = await database.withBusiness(a, async (trx) => {
      const r = await sql<{ expiry: string }>`select '2027-03-01'::date as expiry`.execute(trx);
      return r.rows[0]?.expiry;
    });
    expect(date).toBe('2027-03-01');
  });

  it('returns timestamps as Date instances in UTC', async () => {
    const a = await registerBusiness();
    const biz = await database.withBusiness(a, (trx) =>
      trx.selectFrom('business').select('created_at').executeTakeFirstOrThrow(),
    );
    expect(biz.created_at).toBeInstanceOf(Date);
    expect(Math.abs(biz.created_at.getTime() - Date.now())).toBeLessThan(60_000);
  });
});

describe('Database.ping', () => {
  it('succeeds against a live database', async () => {
    await expect(database.ping(2000)).resolves.toBeUndefined();
  });

  it('rejects within the timeout when every connection is busy', async () => {
    const busy = new Database(
      parseConfig({ APP_ENV: 'test', DATABASE_URL: testDb.appUrl, DATABASE_POOL_MAX: '1' }),
    );
    try {
      // the only pooled connection is held by a slow statement, so the ping has to queue
      const holder = busy.kysely
        .transaction()
        .execute((trx) => sql`select pg_sleep(1.5)`.execute(trx));
      await new Promise((r) => setTimeout(r, 200));
      const started = Date.now();
      await expect(busy.ping(150)).rejects.toThrow(/timed out/);
      expect(Date.now() - started).toBeLessThan(1000);
      await holder;
    } finally {
      await busy.onApplicationShutdown();
    }
  });
});
