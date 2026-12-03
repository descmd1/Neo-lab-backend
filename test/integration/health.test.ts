import { Writable } from 'node:stream';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/bootstrap.js';
import { parseConfig, type AppConfig } from '../../src/platform/config/env.schema.js';
import { Database } from '../../src/platform/database/database.js';
import { createRootLogger } from '../../src/platform/logging/logger.js';
import { ReadinessService } from '../../src/platform/health/readiness.service.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

const apps: NestFastifyApplication[] = [];
const dbs: TestDatabase[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  await Promise.all(dbs.splice(0).map((d) => d.drop()));
});

function configFor(url: string, extra: Record<string, string> = {}): AppConfig {
  return parseConfig({ APP_ENV: 'test', DATABASE_URL: url, ...extra });
}

async function start(
  url: string,
  extra: Record<string, string> = {},
  logger?: ReturnType<typeof createRootLogger>,
) {
  const app = await createApp(configFor(url, extra), logger === undefined ? {} : { logger });
  apps.push(app);
  return app;
}

async function database(migrate: boolean | string): Promise<TestDatabase> {
  const db = await createTestDatabase({ migrate });
  dbs.push(db);
  return db;
}

describe('GET /ready', () => {
  it('is 200 with every check green on a migrated database', async () => {
    const db = await database(true);
    const app = await start(db.appUrl);
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      checks: { database: 'up', migrations: 'current', databaseRole: 'ok' },
    });
  });

  it('is 503 with migrations "pending" when the database was never migrated', async () => {
    const db = await database(false);
    const app = await start(db.appUrl);
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 'unavailable',
      checks: { database: 'up', migrations: 'pending' },
    });
  });

  it('is 503 when only some migrations are applied', async () => {
    const db = await database('0001_tenancy_identity');
    const app = await start(db.appUrl);
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ checks: { database: 'up', migrations: 'pending' } });
  });

  it('is 503 when a recorded migration was modified after being applied', async () => {
    const db = await database(true);
    const owner = await db.ownerClient();
    await owner.query(
      `UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '0002_catalogue_inventory'`,
    );
    await owner.end();
    const app = await start(db.appUrl);
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
  });

  it('is 503 with database "down" when the server is unreachable, without leaking details', async () => {
    const app = await start('postgres://nobody:hunter2@127.0.0.1:1/afro_test_unreachable', {
      READINESS_TIMEOUT_MS: '1000',
      DATABASE_CONNECT_TIMEOUT_MS: '500',
    });
    const started = Date.now();
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'unavailable',
      checks: { database: 'down', migrations: 'unknown', databaseRole: 'unknown' },
    });
    expect(res.body).not.toMatch(/hunter2|127\.0\.0\.1|ECONNREFUSED|nobody/);
  });

  it('turns 503 when the database disappears while the service is running, and recovers when it returns', async () => {
    const db = await database(true);
    const app = await start(db.appUrl, {
      DATABASE_CONNECT_TIMEOUT_MS: '500',
      READINESS_TIMEOUT_MS: '1000',
    });
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);

    const owner = await db.adminClient();
    await owner.query(`ALTER DATABASE ${db.name} ALLOW_CONNECTIONS false`);
    await owner.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [db.name],
    );
    try {
      const down = await app.inject({ method: 'GET', url: '/ready' });
      expect(down.statusCode).toBe(503);
      expect(down.json()).toMatchObject({ checks: { database: 'down' } });
      // liveness is unaffected: the process is fine, it just must not receive traffic
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    } finally {
      await owner.query(`ALTER DATABASE ${db.name} ALLOW_CONNECTIONS true`);
      await owner.end();
    }
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
  });
});

describe('readiness safety rule for staging/production', () => {
  it('reports an unsafe (superuser) database role and refuses readiness only when enforced', async () => {
    const db = await database(true);
    const base = configFor(db.ownerUrl); // owner is a superuser: bypasses row-level security
    const mk = (productionLike: boolean) => {
      const config: AppConfig = { ...base, isProductionLike: productionLike };
      const database = new Database(config);
      return { service: new ReadinessService(database, config), database };
    };

    const lenient = mk(false);
    const strict = mk(true);
    try {
      expect(await lenient.service.check()).toMatchObject({
        ready: true,
        checks: { databaseRole: 'unsafe' },
      });
      expect(await strict.service.check()).toMatchObject({
        ready: false,
        checks: { databaseRole: 'unsafe' },
      });
    } finally {
      await lenient.database.onApplicationShutdown();
      await strict.database.onApplicationShutdown();
    }
  });
});

describe('request logging', () => {
  it('writes one structured completion line per request with the correlation id, and no query string', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const db = await database(true);
    const app = await start(db.appUrl, {}, createRootLogger('info', stream));
    await app.inject({
      method: 'GET',
      url: '/health?token=super-secret-query',
      headers: { 'x-request-id': 'trace-me-12345678', authorization: 'Bearer top-secret' },
    });
    const parsed = lines
      .flatMap((l) => l.split('\n'))
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const done = parsed.find((l) => l.msg === 'request completed');
    expect(done).toMatchObject({
      requestId: 'trace-me-12345678',
      method: 'GET',
      path: '/health',
      statusCode: 200,
    });
    expect(typeof done?.durationMs).toBe('number');
    const text = lines.join('');
    expect(text).not.toContain('super-secret-query');
    expect(text).not.toContain('top-secret');
  });
});
