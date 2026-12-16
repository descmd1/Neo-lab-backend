import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 8 performance evidence (D-067). Seeds a realistic shop (300 000 events over two years:
 * mostly sales, some stock-ins, spoilage and voids, plus a second business so the per-tenant filter
 * matters) and records the query plans of the period report query. Not a performance target: it
 * measures, prints the plans, and asserts only that the new indexes are used and that no scan of
 * the whole event table remains.
 */
let api: Api;
beforeAll(async () => {
  api = await startApi();
}, 120_000);
afterAll(async () => {
  await api.close();
});

const SALES_SQL = `
  SELECT e.product_id, sum((e.payload->>'totalMinor')::bigint), count(*)
    FROM stock_event e
   WHERE e.business_id = $1 AND e.type = 'sale'
     AND e.occurred_at >= $2 AND e.occurred_at < $3
     AND NOT EXISTS (SELECT 1 FROM stock_event v
                      WHERE v.business_id = e.business_id AND v.type = 'sale_void'
                        AND v.reverses_event_id = e.id)
   GROUP BY e.product_id`;

describe('report query plans', () => {
  it('uses the report indexes on a 300k-event history', async () => {
    const mine = await api.register();
    const other = await api.register();
    const c = await api.db.ownerClient();
    try {
      const seed = async (
        businessId: string,
        n: number,
        real?: { productId: string; unitId: string },
      ) => {
        const dev = (
          await c.query<{ id: string; uid: string }>(
            `SELECT d.id, a.id AS uid FROM device d JOIN app_user a ON a.business_id = d.business_id
              WHERE d.business_id = $1 LIMIT 1`,
            [businessId],
          )
        ).rows[0];
        const productId = real?.productId ?? randomUUID();
        const unitId = real?.unitId ?? randomUUID();
        if (real === undefined)
          await c.query(
            `INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Perf item')`,
            [productId, businessId],
          );
        // Seeding is not what this test measures, and it was ~90 of its ~100 seconds. A probe (100k rows) showed
        // ~80% of the insert time is the five foreign-key checks per row (26 s with them, 5 s without), not the
        // indexes. Every id used below is a real, existing row, which is verified after seeding, so the checks are
        // skipped for the seed statement only (needs a superuser; otherwise the normal, slower insert is used).
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica').catch(async () => {
          await c.query('ROLLBACK');
          await c.query('BEGIN');
        });
        await c.query(
          `INSERT INTO stock_event (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq, reverses_event_id)
           SELECT g, $1, g, $2, $3,
                  CASE WHEN n % 50 = 0 THEN 'stock_in' WHEN n % 40 = 0 THEN 'spoilage' ELSE 'sale' END,
                  $4,
                  CASE WHEN n % 50 = 0 THEN jsonb_build_object('batchId', gen_random_uuid(), 'unitId', $5::text, 'qty', 10, 'qtyBase', 10, 'totalCostMinor', 1000)
                       WHEN n % 40 = 0 THEN jsonb_build_object('unitId', $5::text, 'qty', 1, 'qtyBase', 1, 'reason', 'damaged')
                       ELSE jsonb_build_object('unitId', $5::text, 'qty', 1, 'qtyBase', 1, 'unitPriceMinor', 150, 'totalMinor', 150) END,
                  timestamptz '2028-01-01' + (n * interval '210 seconds'),
                  n, NULL
             FROM (SELECT gen_random_uuid() AS g, n FROM generate_series(1, ${n}) n) x`,
          [businessId, dev?.id, dev?.uid, productId, unitId],
        );
        await c.query('COMMIT');
      };
      const pid = randomUUID();
      const uid = randomUUID();
      const created = await api.app.inject({
        method: 'POST',
        url: '/products',
        headers: { authorization: `Bearer ${mine.owner.accessToken}` },
        payload: {
          id: pid,
          name: 'Perf item',
          category: '',
          reorderLevelBase: 0,
          isFavourite: false,
          units: [
            {
              id: uid,
              name: 'kg',
              factor: 1,
              isBase: true,
              isDefaultSale: true,
              allowFraction: true,
            },
          ],
        },
      });
      expect(created.statusCode).toBe(204);
      // phase timings are printed so a slow run shows WHICH phase was slow (seeding, replay or the queries)
      const tSeed = Date.now();
      await seed(mine.businessId, 300_000, { productId: pid, unitId: uid });
      await seed(other.businessId, 50_000);
      await c.query('ANALYZE stock_event');
      console.log(`--- seeding 350000 events and ANALYZE: ${Date.now() - tSeed} ms`);
      // the skipped foreign-key checks must still hold: no event points at a missing device, user or product
      const dangling = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM stock_event e
          WHERE NOT EXISTS (SELECT 1 FROM device d WHERE d.business_id = e.business_id AND d.id = e.device_id)
             OR NOT EXISTS (SELECT 1 FROM app_user u WHERE u.business_id = e.business_id AND u.id = e.user_id)
             OR NOT EXISTS (SELECT 1 FROM product p WHERE p.business_id = e.business_id AND p.id = e.product_id)`,
      );
      expect(Number(dangling.rows[0]?.n)).toBe(0);

      // the replay behind slow movers, reorder and the stock list reads the whole history
      const t0 = Date.now();
      const slow = await api.app.inject({
        method: 'GET',
        url: '/reports/movers?from=2029-12-01&to=2029-12-07',
        headers: { authorization: `Bearer ${mine.owner.accessToken}` },
      });
      console.log(
        `--- GET /reports/movers with 300000 events: ${slow.statusCode} in ${Date.now() - t0} ms`,
      );
      const t1 = Date.now();
      const quick = await api.app.inject({
        method: 'GET',
        url: '/reports/sales?from=2029-12-01&to=2029-12-07',
        headers: { authorization: `Bearer ${mine.owner.accessToken}` },
      });
      console.log(
        `--- GET /reports/sales with 300000 events: ${quick.statusCode} in ${Date.now() - t1} ms`,
      );
      expect(quick.statusCode).toBe(200);

      const run = async (label: string, drop: string[]) => {
        await c.query('BEGIN');
        try {
          for (const i of drop) await c.query(`DROP INDEX ${i}`);
          const r = await c.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, BUFFERS) ${SALES_SQL}`,
            [mine.businessId, '2029-12-01T00:00:00Z', '2029-12-08T00:00:00Z'],
          );
          const plan = r.rows.map((x) => x['QUERY PLAN']).join('\n');
          console.log(`--- ${label}\n${plan}`);
          return plan;
        } finally {
          await c.query('ROLLBACK');
        }
      };

      const none = await run('without the 0012 index', ['stock_event_reverses_idx']);
      const withIdx = await run('with the 0012 index', []);
      // without it the void lookup scans the whole table; with it, an index probe per sale
      expect(none).toMatch(/Seq Scan on stock_event v/);
      expect(withIdx).toMatch(/stock_event_reverses_idx/);
      expect(withIdx).not.toMatch(/Seq Scan on stock_event/);
    } finally {
      await c.end();
    }
  }, 300_000);
});
