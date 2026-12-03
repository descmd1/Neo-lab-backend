import { randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  grantRuntimeRole,
  migrateUp,
  resolveMigrationsDir,
} from '../../src/platform/database/migrator.js';

/**
 * Disposable PostgreSQL databases for integration tests. Each call creates a brand-new database
 * (afro_test_<random>) on the server named by TEST_DATABASE_ADMIN_URL and drops it afterwards.
 * Refuses to run against a non-local server so a shared database can never be touched.
 */

const DEFAULT_ADMIN_URL = 'postgres://afro:local-dev-only-password@localhost:54329/postgres';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export const APP_TEST_ROLE = 'afro_app_test';
const APP_TEST_PASSWORD = 'test-only-app-password';
/**
 * An ordinary schema-owner role (not a superuser, no BYPASSRLS), like the migration role on a
 * managed PostgreSQL. FORCE ROW LEVEL SECURITY binds it, so it sees what production's owner sees.
 */
export const OWNER_TEST_ROLE = 'afro_owner_test';
const OWNER_TEST_PASSWORD = 'test-only-owner-password';

export interface TestDatabase {
  name: string;
  /** schema-owner / superuser connection string (used to migrate and seed) */
  ownerUrl: string;
  /** runtime role (NOSUPERUSER, NOBYPASSRLS): what the application connects as */
  appUrl: string;
  /** Opens an owner-level client. Caller must end() it. */
  ownerClient(): Promise<pg.Client>;
  /** Opens an app-role client. Caller must end() it. */
  appClient(): Promise<pg.Client>;
  /** Opens a client on the server's maintenance database (for DDL on this database). */
  adminClient(): Promise<pg.Client>;
  drop(): Promise<void>;
}

function adminUrl(): URL {
  const url = new URL(process.env.TEST_DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL);
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error('Refusing to run tests: TEST_DATABASE_ADMIN_URL must point at a local server');
  }
  return url;
}

function withDatabase(base: URL, db: string, user?: string, password?: string): string {
  const u = new URL(base.toString());
  u.pathname = `/${db}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
}

export async function createTestDatabase(
  options: { migrate?: boolean | string; ordinaryOwner?: boolean } = {},
): Promise<TestDatabase> {
  const base = adminUrl();
  const name = `afro_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: base.toString() });
  await admin.connect();
  try {
    // roles are cluster-wide: create once, serialised across parallel test files
    await admin.query('SELECT pg_advisory_lock(726155002)');
    const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_TEST_ROLE]);
    if (exists.rowCount === 0) {
      await admin.query(
        `CREATE ROLE ${APP_TEST_ROLE} LOGIN PASSWORD '${APP_TEST_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
      );
    }
    if (options.ordinaryOwner === true) {
      const owner = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
        OWNER_TEST_ROLE,
      ]);
      if (owner.rowCount === 0) {
        await admin.query(
          `CREATE ROLE ${OWNER_TEST_ROLE} LOGIN PASSWORD '${OWNER_TEST_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
        );
      }
    }
    await admin.query('SELECT pg_advisory_unlock(726155002)');
    await admin.query(
      options.ordinaryOwner === true
        ? `CREATE DATABASE ${name} OWNER ${OWNER_TEST_ROLE}`
        : `CREATE DATABASE ${name}`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${APP_TEST_ROLE}`);
  } finally {
    await admin.end();
  }

  const ownerUrl =
    options.ordinaryOwner === true
      ? withDatabase(base, name, OWNER_TEST_ROLE, OWNER_TEST_PASSWORD)
      : withDatabase(base, name);
  const appUrl = withDatabase(base, name, APP_TEST_ROLE, APP_TEST_PASSWORD);

  const db: TestDatabase = {
    name,
    ownerUrl,
    appUrl,
    async ownerClient() {
      const c = new pg.Client({ connectionString: ownerUrl });
      await c.connect();
      return c;
    },
    async appClient() {
      const c = new pg.Client({ connectionString: appUrl });
      await c.connect();
      return c;
    },
    async adminClient() {
      const c = new pg.Client({ connectionString: base.toString() });
      await c.connect();
      return c;
    },
    async drop() {
      const a = new pg.Client({ connectionString: base.toString() });
      await a.connect();
      try {
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.end();
      }
    },
  };

  if (options.migrate !== false) {
    const c = await db.ownerClient();
    try {
      const upTo = typeof options.migrate === 'string' ? options.migrate : undefined;
      await migrateUp(c, resolveMigrationsDir(undefined), upTo === undefined ? {} : { upTo });
      await grantRuntimeRole(c, APP_TEST_ROLE);
    } finally {
      await c.end();
    }
  }
  return db;
}
