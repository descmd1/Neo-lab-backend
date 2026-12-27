import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlertsScheduler } from '../../src/alerts-scheduler.js';
import { AlertsJob } from '../../src/modules/alerts/alerts.job.js';
import { DeviceRecordRetention } from '../../src/modules/tenancy/device-record-retention.js';
import {
  migrateDown,
  migrateUp,
  resolveMigrationsDir,
} from '../../src/platform/database/migrator.js';
import { startApi, type Api, type Tenant } from '../support/api.js';
import { createTestDatabase, OWNER_TEST_ROLE } from '../support/test-db.js';

/**
 * The scheduled jobs on a database owned by an ordinary role (not superuser, not BYPASSRLS), as on
 * a managed PostgreSQL. FORCE row-level security binds that owner, which a superuser owner hides.
 */
let api: Api;
let a: Tenant;
let b: Tenant;
beforeAll(async () => {
  api = await startApi({ ordinaryOwner: true });
  a = await api.register();
  b = await api.register();
});
afterAll(async () => {
  await api.close();
});

/** Runs SQL as the schema owner inside one business, as forced row-level security requires. */
async function inBusiness<R extends object>(
  businessId: string,
  text: string,
  values: unknown[] = [],
): Promise<R[]> {
  const c = await api.db.ownerClient();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
    const r = await c.query<R>(text, values);
    await c.query('COMMIT');
    return r.rows;
  } finally {
    await c.end();
  }
}
async function asOwner(text: string): Promise<void> {
  const c = await api.db.ownerClient();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

/** A discard record received `days` ago. */
async function aged(t: Tenant, days: number): Promise<string> {
  const recordId = randomUUID();
  await inBusiness(
    t.businessId,
    `INSERT INTO device_discard_record (business_id, record_id, actor_user_id, affected_user_id,
       device_id, received_at, expires_at, counts, items)
     VALUES ($1, $2, $3, $3, $4, now() - $5 * interval '1 day',
       now() - $5 * interval '1 day' + interval '90 days', '{"sale":1}', '[]')`,
    [t.businessId, recordId, t.owner.user.id, t.owner.deviceId, days],
  );
  return recordId;
}
const recordsOf = async (t: Tenant) =>
  (
    await inBusiness<{ record_id: string }>(
      t.businessId,
      'SELECT record_id FROM device_discard_record ORDER BY record_id',
    )
  ).map((r) => r.record_id);

/** Runs one scheduled pass as the worker does and returns what it logged. */
async function scheduled(job: { runOnce(): Promise<unknown> }, name: string) {
  const logger = { info: vi.fn(), error: vi.fn() };
  const scheduler = new AlertsScheduler(job, 3_600_000, logger, name);
  scheduler.start();
  await vi.waitFor(() => {
    expect(logger.info.mock.calls.length + logger.error.mock.calls.length).toBeGreaterThan(0);
  });
  await scheduler.stop();
  const events = (calls: unknown[][]) => calls.map((c) => c[0] as Record<string, unknown>);
  return { info: events(logger.info.mock.calls), error: events(logger.error.mock.calls) };
}

describe('an ordinary database owner', () => {
  it('is what these tests really use, for the owner and for the application', async () => {
    for (const open of [() => api.db.ownerClient(), () => api.db.appClient()]) {
      const c = await open();
      try {
        const r = await c.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
          'SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
        );
        expect(r.rows[0]).toMatchObject({ rolsuper: false, rolbypassrls: false });
      } finally {
        await c.end();
      }
    }
    const c = await api.db.ownerClient();
    try {
      const fn = await c.query<{ owner: string }>(
        `SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc
          WHERE proname = 'alerts_list_businesses'`,
      );
      expect(fn.rows[0]?.owner).toBe(OWNER_TEST_ROLE);
    } finally {
      await c.end();
    }
  });

  it('gives the application the business ids through the function and nothing else', async () => {
    const c = await api.db.appClient();
    try {
      const listed = await c.query<{ business_id: string }>(
        'SELECT business_id FROM alerts_list_businesses()',
      );
      expect(listed.rows.map((r) => r.business_id).sort()).toEqual(
        [a.businessId, b.businessId].sort(),
      );
      await expect(c.query('SELECT * FROM business_directory')).rejects.toMatchObject({
        code: '42501',
      });
      // tenant policies are unchanged: outside a business the application still sees none
      expect((await c.query('SELECT 1 FROM business')).rowCount).toBe(0);
    } finally {
      await c.end();
    }
  });

  it('cleanup deletes expired records of every business and keeps the rest', async () => {
    const [aOld, aNew, bOld, bNew] = [
      await aged(a, 91),
      await aged(a, 89),
      await aged(b, 120),
      await aged(b, 1),
    ];
    expect(await recordsOf(a)).toEqual([aOld, aNew].sort()); // one business sees only its own
    expect(await recordsOf(b)).toEqual([bOld, bNew].sort());
    const summary = await api.app.get(DeviceRecordRetention).runOnce();
    expect(summary).toEqual({ businesses: 2, failed: 0, deleted: 2 });
    expect(await recordsOf(a)).toEqual([aNew]);
    expect(await recordsOf(b)).toEqual([bNew]);
  });

  it('the alerts pass finds each business and raises its low-stock alert', async () => {
    for (const t of [a, b]) {
      const res = await api.call('POST', '/products', {
        token: t.owner.accessToken,
        body: {
          id: randomUUID(),
          name: 'Running low',
          category: '',
          reorderLevelBase: 10,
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
        },
      });
      expect(res.statusCode, res.body).toBe(204);
    }
    const summary = await api.app.get(AlertsJob).runOnce();
    expect(summary).toMatchObject({ businesses: 2, failed: 0, alertsCreated: 2 });
    for (const t of [a, b]) {
      const alerts = await api.call('GET', '/alerts', { token: t.owner.accessToken });
      expect(alerts.json<unknown[]>()).toHaveLength(1);
    }
  });

  it.each([
    [
      'the function cannot be called',
      'REVOKE EXECUTE ON FUNCTION alerts_list_businesses() FROM afro_app_test',
      'GRANT EXECUTE ON FUNCTION alerts_list_businesses() TO afro_app_test',
    ],
    [
      'row-level security would hide the businesses',
      'ALTER TABLE business_directory FORCE ROW LEVEL SECURITY',
      'ALTER TABLE business_directory NO FORCE ROW LEVEL SECURITY',
    ],
  ])('reports a failed pass, not an empty one, when %s', async (_label, breakIt, repair) => {
    await asOwner(breakIt);
    try {
      for (const [job, name] of [
        [api.app.get(DeviceRecordRetention), 'device_retention'],
        [api.app.get(AlertsJob), 'alerts'],
      ] as const) {
        const logged = await scheduled(job, name);
        expect(logged.info).toEqual([]);
        expect(logged.error).toEqual([
          { event: `${name}_job_failed`, error: expect.any(String) as unknown, code: '42501' },
        ]);
      }
    } finally {
      await asOwner(repair);
    }
  });

  it('reports businesses that could not be processed as an incomplete pass', async () => {
    await asOwner('REVOKE DELETE ON device_discard_record FROM afro_app_test');
    try {
      const logged = await scheduled(api.app.get(DeviceRecordRetention), 'device_retention');
      expect(logged.info).toEqual([]);
      expect(logged.error).toEqual([
        {
          event: 'device_retention_job_incomplete',
          summary: { businesses: 2, failed: 2, deleted: 0 },
        },
      ]);
    } finally {
      await asOwner('GRANT DELETE ON device_discard_record TO afro_app_test');
    }
  });
});

describe('migration 0018 on a database that already has businesses', () => {
  it('lists them, keeps forced row-level security, and rolls back', async () => {
    const db = await createTestDatabase({
      migrate: '0017_device_discard_records',
      ordinaryOwner: true,
    });
    try {
      const c = await db.ownerClient();
      try {
        const id = randomUUID();
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.business_id', $1, true)`, [id]);
        await c.query(
          `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Old Shop', 'NGN', 'Africa/Lagos')`,
          [id],
        );
        await c.query('COMMIT');
        const listed = async () =>
          (
            await c.query<{ business_id: string }>(
              'SELECT business_id FROM alerts_list_businesses()',
            )
          ).rows;
        expect(await listed()).toEqual([]); // the fault: nothing found, no error

        const dir = resolveMigrationsDir(undefined);
        expect(await migrateUp(c, dir, { upTo: '0018_business_directory' })).toEqual([
          '0018_business_directory',
        ]);
        expect(await listed()).toEqual([{ business_id: id }]);
        const forced = await c.query<{ relforcerowsecurity: boolean }>(
          `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'business'`,
        );
        expect(forced.rows[0]?.relforcerowsecurity).toBe(true);
        expect(await migrateDown(c, dir, 1)).toEqual(['0018_business_directory']);
        expect(await migrateUp(c, dir, { upTo: '0018_business_directory' })).toEqual([
          '0018_business_directory',
        ]);
        expect(await listed()).toEqual([{ business_id: id }]);
      } finally {
        await c.end();
      }
    } finally {
      await db.drop();
    }
  });
});
