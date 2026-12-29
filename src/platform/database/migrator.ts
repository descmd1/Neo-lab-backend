import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClientBase } from 'pg';

/**
 * Minimal SQL migration runner. Migrations are hand-written SQL files:
 *   migrations/0001_name.up.sql  and  migrations/0001_name.down.sql
 * Each runs in its own transaction. Applied files are recorded with a checksum so an edited,
 * already-applied migration is detected instead of silently diverging. A session advisory lock
 * keeps two deploys from migrating at once. The application never runs this at boot.
 */

const LOCK_KEY = 726_155_001;
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.(up|down)\.sql$/;

export interface Migration {
  /** e.g. "0001_tenancy_identity" */
  name: string;
  version: number;
  up: string;
  down: string;
  checksum: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
  applied_at: Date;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/**
 * Finds the migrations directory: the configured path, or the nearest `migrations` folder walking
 * up from this file (works from sources, from dist/, and inside the Docker image).
 */
export function resolveMigrationsDir(configured: string | undefined): string {
  if (configured !== undefined) return path.resolve(configured);
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, 'migrations');
    if (existsSync(path.join(candidate, '0001_tenancy_identity.up.sql'))) return candidate;
    dir = path.dirname(dir);
  }
  throw new MigrationError('Could not locate the migrations directory; set MIGRATIONS_DIR');
}

export async function loadMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const byName = new Map<string, { version: number; up?: string; down?: string }>();
  for (const f of files) {
    const m = FILE_RE.exec(f);
    if (m === null) throw new MigrationError(`Unrecognised migration file name: ${f}`);
    const [, version, slug, direction] = m;
    const name = `${version ?? ''}_${slug ?? ''}`;
    const entry = byName.get(name) ?? { version: Number(version) };
    const sql = await readFile(path.join(dir, f), 'utf8');
    if (direction === 'up') entry.up = sql;
    else entry.down = sql;
    byName.set(name, entry);
  }
  const migrations: Migration[] = [];
  for (const [name, e] of [...byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (e.up === undefined || e.down === undefined) {
      throw new MigrationError(`Migration ${name} needs both an .up.sql and a .down.sql file`);
    }
    migrations.push({
      name,
      version: e.version,
      up: e.up,
      down: e.down,
      checksum: createHash('sha256').update(e.up).digest('hex'),
    });
  }
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new MigrationError(`Migration versions must be contiguous from 0001; found ${m.name}`);
    }
  });
  return migrations;
}

async function ensureTable(client: ClientBase): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
}

export async function appliedMigrations(client: ClientBase): Promise<AppliedMigration[]> {
  const exists = await client.query<{ t: string | null }>(
    `SELECT to_regclass('public.schema_migrations') AS t`,
  );
  if (exists.rows[0]?.t === null || exists.rows[0] === undefined) return [];
  const res = await client.query<AppliedMigration>(
    'SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name',
  );
  return res.rows;
}

async function withLock<T>(client: ClientBase, fn: () => Promise<T>): Promise<T> {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
  }
}

function verifyApplied(all: Migration[], applied: AppliedMigration[]): void {
  applied.forEach((a, i) => {
    const m = all[i];
    if (m?.name !== a.name) {
      throw new MigrationError(`Applied migration ${a.name} is not in the migrations directory`);
    }
    if (m.checksum !== a.checksum) {
      throw new MigrationError(
        `Migration ${a.name} was modified after it was applied; add a new migration instead`,
      );
    }
  });
}

/** Applies pending migrations in order, optionally stopping after `upTo` (a migration name). */
export async function migrateUp(
  client: ClientBase,
  dir: string,
  options: { upTo?: string } = {},
): Promise<string[]> {
  const all = await loadMigrations(dir);
  if (options.upTo !== undefined && !all.some((m) => m.name === options.upTo)) {
    throw new MigrationError(`Unknown migration ${options.upTo}`);
  }
  return withLock(client, async () => {
    await ensureTable(client);
    const applied = await appliedMigrations(client);
    verifyApplied(all, applied);
    const ran: string[] = [];
    for (const m of all.slice(applied.length)) {
      await client.query('BEGIN');
      try {
        await client.query(m.up);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          m.name,
          m.checksum,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      ran.push(m.name);
      if (m.name === options.upTo) break;
    }
    return ran;
  });
}

/** Reverts the most recent `steps` migrations (default 1). Development and test use only. */
export async function migrateDown(client: ClientBase, dir: string, steps = 1): Promise<string[]> {
  const all = await loadMigrations(dir);
  return withLock(client, async () => {
    await ensureTable(client);
    const applied = await appliedMigrations(client);
    verifyApplied(all, applied);
    const ran: string[] = [];
    for (const a of applied.slice().reverse().slice(0, steps)) {
      const m = all.find((x) => x.name === a.name);
      if (m === undefined) throw new MigrationError(`Unknown migration ${a.name}`);
      await client.query('BEGIN');
      try {
        await client.query(m.down);
        await client.query('DELETE FROM schema_migrations WHERE name = $1', [m.name]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      ran.push(m.name);
    }
    return ran;
  });
}

export interface MigrationStatus {
  applied: string[];
  pending: string[];
  /** true when every file is applied and nothing unknown or modified is recorded */
  current: boolean;
}

export async function migrationStatus(client: ClientBase, dir: string): Promise<MigrationStatus> {
  const all = await loadMigrations(dir);
  const applied = await appliedMigrations(client);
  let consistent = true;
  try {
    verifyApplied(all, applied);
  } catch {
    consistent = false;
  }
  const appliedNames = applied.map((a) => a.name);
  const pending = all.map((m) => m.name).filter((n) => !appliedNames.includes(n));
  return { applied: appliedNames, pending, current: consistent && pending.length === 0 };
}

const ROLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Gives the runtime (non-owner, non-superuser) role exactly the privileges it needs. Idempotent.
 * Stock events are insert/select only; reference data and migration bookkeeping are read-only
 * (readiness compares applied migrations with the files shipped in the build).
 */
export async function grantRuntimeRole(client: ClientBase, role: string): Promise<void> {
  if (!ROLE_RE.test(role)) throw new MigrationError('Invalid database role name');
  const r = `"${role}"`;
  await client.query(`GRANT USAGE ON SCHEMA public TO ${r}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${r}`);
  const revokes: [string, string][] = [
    ['schema_migrations', 'INSERT, UPDATE, DELETE, TRUNCATE'],
    ['currency', 'INSERT, UPDATE, DELETE, TRUNCATE'],
    ['stock_event', 'UPDATE, DELETE, TRUNCATE'],
    // expired stock approvals (0010): written once by the approval route, never changed or deleted
    ['expired_stock_approval', 'UPDATE, DELETE, TRUNCATE'],
    // alerts and push (0011): alert history and the delivery record are never deleted; the
    // delivery attempt history is also never changed
    ['alert', 'DELETE, TRUNCATE'],
    ['alert_user_state', 'DELETE, TRUNCATE'],
    ['push_notice', 'UPDATE, DELETE, TRUNCATE'],
    ['push_delivery', 'DELETE, TRUNCATE'],
    ['push_delivery_attempt', 'UPDATE, DELETE, TRUNCATE'],
    ['push_subscription', 'DELETE, TRUNCATE'],
    // identity (0003): the audit trail is append-only; login_identity is reachable only through
    // the SECURITY DEFINER function auth_resolve_login, never directly
    ['audit_log', 'UPDATE, DELETE, TRUNCATE'],
    // discard details (0017): never changed; DELETE stays for the cleanup job, and a trigger
    // refuses it until the row has expired
    ['device_discard_record', 'UPDATE, TRUNCATE'],
    ['login_identity', 'ALL'],
    // business ids for the scheduled jobs (0018): read only through alerts_list_businesses()
    ['business_directory', 'ALL'],
    // operator access (0004): the application can read a registration code's state and mark it
    // used (column grants below) but never create, extend or delete one; the operator audit is
    // not reachable from the application at all
    ['registration_invite', 'ALL'],
    ['operator_audit', 'ALL'],
    // operator identity (0006): accounts and two-person requests are never reachable from the application
    ['operator_account', 'ALL'],
    ['operator_request', 'ALL'],
    // operator web sign-in (0014): credentials are created only by the signed command; sessions never deleted
    ['operator_credential', 'ALL'],
    ['operator_session', 'ALL'],
    // two-person credential resets (0015): only the signed command line reads or writes them
    ['operator_credential_reset', 'ALL'],
    // count review (0009, DEF-028): a review is only ever decided (one UPDATE), never deleted; its
    // lines are written once and never changed
    ['count_review', 'DELETE, TRUNCATE'],
    ['count_review_line', 'UPDATE, DELETE, TRUNCATE'],
  ];
  for (const [table, privileges] of revokes) {
    // stock_event does not exist yet when only the earliest migrations are applied
    const found = await client.query<{ t: string | null }>(`SELECT to_regclass($1) AS t`, [
      `public.${table}`,
    ]);
    if (found.rows[0]?.t !== null && found.rows[0] !== undefined) {
      await client.query(`REVOKE ${privileges} ON ${table} FROM ${r}`);
    }
  }
  const registration = await client.query<{ t: string | null }>(
    `SELECT to_regclass('public.registration_invite') AS t`,
  );
  if (registration.rows[0]?.t !== null && registration.rows[0] !== undefined) {
    await client.query(
      `GRANT SELECT (id, token_hash, bound_email, expires_at, revoked_at, used_at, used_business_id) ON registration_invite TO ${r}`,
    );
    await client.query(`GRANT UPDATE (used_at, used_business_id) ON registration_invite TO ${r}`);
  }
  // operator HTTP API (0013): the narrowest access the operator endpoints need. Column grants only;
  // the row-level policies created by 0013 decide which rows (see that migration).
  const operatorApi = await client.query<{ n: string }>(
    `SELECT name AS n FROM schema_migrations WHERE name = '0013_operator_api'`,
  );
  if (operatorApi.rows.length === 1) {
    await client.query(
      `GRANT SELECT (id, handle, display_name, public_key, fingerprint, status) ON operator_account TO ${r}`,
    );
    await client.query(
      `GRANT INSERT (created_at, operator, action, reason, metadata, operator_id, outcome, signed_payload, signature) ON operator_audit TO ${r}`,
    );
    await client.query(
      `GRANT SELECT (note, created_by_operator, created_by_operator_id, created_at) ON registration_invite TO ${r}`,
    );
    await client.query(
      `GRANT INSERT (id, token_hash, note, bound_email, created_by_operator, created_by_operator_id, created_at, expires_at) ON registration_invite TO ${r}`,
    );
    await client.query(`GRANT UPDATE (revoked_at) ON registration_invite TO ${r}`);
  }
  const operatorWeb = await client.query<{ n: string }>(
    `SELECT name AS n FROM schema_migrations WHERE name = '0014_operator_web_auth'`,
  );
  if (operatorWeb.rows.length === 1) {
    await client.query(`GRANT SELECT ON operator_credential TO ${r}`);
    await client.query(
      `GRANT UPDATE (password_hash, must_change_password, password_changed_at, totp_secret_enc, totp_enrolled_at, totp_last_step, recovery_code_hashes, updated_at) ON operator_credential TO ${r}`,
    );
    await client.query(`GRANT SELECT, INSERT ON operator_session TO ${r}`);
    await client.query(
      `GRANT UPDATE (token_hash, stage, expires_at, idle_expires_at, last_seen_at, mfa_failures, revoked_at, revoked_reason) ON operator_session TO ${r}`,
    );
  }
  const resolver = await client.query<{ f: string | null }>(
    `SELECT to_regprocedure('public.auth_resolve_login(text)') AS f`,
  );
  if (resolver.rows[0]?.f !== null && resolver.rows[0] !== undefined) {
    await client.query(`GRANT EXECUTE ON FUNCTION auth_resolve_login(text) TO ${r}`);
  }
  const lister = await client.query<{ f: string | null }>(
    `SELECT to_regprocedure('public.alerts_list_businesses()') AS f`,
  );
  if (lister.rows[0]?.f !== null && lister.rows[0] !== undefined) {
    await client.query(`GRANT EXECUTE ON FUNCTION alerts_list_businesses() TO ${r}`);
  }
}
