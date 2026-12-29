import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api, type Tenant } from '../support/api.js';

/** A deadlock or serialization failure is a retryable 503 that leaves nothing behind (D-090). */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const newProduct = () => ({
  id: randomUUID(),
  name: `Garri ${randomUUID()}`,
  category: 'Food',
  reorderLevelBase: 0,
  isFavourite: false,
  units: [
    {
      id: randomUUID(),
      name: 'kg',
      factor: 1,
      isBase: true,
      isDefaultSale: true,
      allowFraction: true,
    },
  ],
});
const stockIn = (p: ReturnType<typeof newProduct>) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: new Date(Date.now() - 60_000).toISOString(),
  payload: {
    batchId: randomUUID(),
    unitId: p.units[0]?.id,
    qty: 5,
    qtyBase: 5,
    totalCostMinor: 500,
  },
});
const post = (t: Tenant, url: string, body: object, key?: string) =>
  api.call('POST', url, {
    token: t.owner.accessToken,
    body,
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
  });
async function sql(statement: string, params: unknown[] = []): Promise<number> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query(statement, params)).rowCount ?? 0;
  } finally {
    await c.end();
  }
}
const events = (t: Tenant) =>
  sql('SELECT 1 FROM stock_event WHERE business_id = $1', [t.businessId]);

/** Makes the next writes to `table` fail with `sqlstate`, after the rows are written. */
async function failingWrites<T>(
  table: string,
  sqlstate: string,
  run: () => Promise<T>,
): Promise<T> {
  await sql(`CREATE OR REPLACE FUNCTION test_abort() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'simulated' USING ERRCODE = '${sqlstate}'; END $$`);
  await sql(
    `CREATE TRIGGER test_abort AFTER INSERT ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION test_abort()`,
  );
  try {
    return await run();
  } finally {
    await sql(`DROP TRIGGER test_abort ON ${table}`);
  }
}

describe.each(['40P01', '40001'])('a transaction aborted with %s', (sqlstate) => {
  it('stores none of a sync batch, answers 503, and the same batch then goes through', async () => {
    const t = await api.register();
    const p = newProduct();
    expect((await post(t, '/products', p)).statusCode).toBe(204);
    const batch = { events: [stockIn(p), stockIn(p)] };

    const aborted = await failingWrites('stock_event', sqlstate, () =>
      post(t, '/sync/events', batch),
    );
    expect(aborted.statusCode).toBe(503);
    expect(aborted.json()).toMatchObject({ code: 'service_unavailable' });
    expect(await events(t)).toBe(0);

    const retry = await post(t, '/sync/events', batch);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json<{ accepted: string[] }>().accepted).toHaveLength(2);
    expect(await events(t)).toBe(2);
  });

  it('keeps no idempotency receipt, so a keyed change can be retried unchanged', async () => {
    const t = await api.register();
    const p = newProduct();
    const key = randomUUID();
    const receipts = () => sql('SELECT 1 FROM mutation_receipt WHERE idempotency_key = $1', [key]);

    const aborted = await failingWrites('product', sqlstate, () => post(t, '/products', p, key));
    expect(aborted.statusCode).toBe(503);
    expect(await receipts()).toBe(0);

    expect((await post(t, '/products', p, key)).statusCode).toBe(204);
    expect(await receipts()).toBe(1);
  });
});

describe('a real deadlock during a sync upload', () => {
  it('answers 503, stores nothing and succeeds when sent again', async () => {
    const t = await api.register();
    const p = newProduct();
    expect((await post(t, '/products', p)).statusCode).toBe(204);
    const batch = { events: [stockIn(p)] };

    // Takes the locks in the order a photo change does: the product row, then sync_state.
    const other = await api.db.ownerClient();
    const watcher = await api.db.ownerClient();
    try {
      await other.query('BEGIN');
      // the upload must be the one that detects the cycle and is aborted
      await other.query(`SET LOCAL deadlock_timeout = '20s'`);
      await other.query('SELECT 1 FROM product WHERE id = $1 FOR UPDATE', [p.id]);
      const upload = post(t, '/sync/events', batch).then((r) => r);
      await expect
        .poll(
          async () =>
            (
              await watcher.query(
                `SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              )
            ).rowCount,
          { interval: 10, timeout: 10_000 },
        )
        .toBe(1);
      await other.query('UPDATE product SET name = name WHERE id = $1', [p.id]);
      await other.query('ROLLBACK');

      const aborted = await upload;
      expect(aborted.statusCode, aborted.body).toBe(503);
    } finally {
      await other.end();
      await watcher.end();
    }
    expect(await events(t)).toBe(0);

    const retry = await post(t, '/sync/events', batch);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(await events(t)).toBe(1);
  });
});
