import { Injectable, Inject, type OnApplicationShutdown } from '@nestjs/common';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import type { DB } from './db-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Builds the pool with the type mapping documented in db-types.ts. */
export function createPool(config: AppConfig['database']): pg.Pool {
  type TypeIdArg = Parameters<typeof pg.types.getTypeParser>[0];
  const types: pg.CustomTypesConfig = {
    getTypeParser: ((oid: TypeIdArg, format: 'text' | 'binary' = 'text') => {
      // date: keep "YYYY-MM-DD" instead of a JS Date in the server timezone
      if (oid === pg.types.builtins.DATE) return (v: string) => v;
      return pg.types.getTypeParser(oid, format) as unknown;
    }) as pg.CustomTypesConfig['getTypeParser'],
  };
  const ssl =
    config.ssl === 'disable'
      ? false
      : config.ssl === 'verify-full'
        ? { rejectUnauthorized: true }
        : { rejectUnauthorized: false };
  return new pg.Pool({
    connectionString: config.url,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    idleTimeoutMillis: 30_000,
    ssl,
    // queries are bounded so a stuck statement cannot hold a request or a connection forever
    statement_timeout: 30_000,
    types,
  });
}

export type Tx = Transaction<DB>;

/**
 * The only way application code reaches the database. Every unit of work is a transaction that
 * is bound to one business via `set_config('app.business_id', ..., true)`, which activates the
 * row-level-security policies. There is deliberately no un-scoped *data* path here; the only
 * exceptions are `resolveLogin` (one SECURITY DEFINER function that returns two ids) and the
 * operational health checks, which read no tenant rows.
 */
@Injectable()
export class Database implements OnApplicationShutdown {
  readonly kysely: Kysely<DB>;
  private readonly pool: pg.Pool;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = createPool(config.database);
    // an idle-client error (e.g. server restart) must not crash the process
    this.pool.on('error', () => undefined);
    this.kysely = new Kysely<DB>({ dialect: new PostgresDialect({ pool: this.pool }) });
  }

  /** Runs `fn` in a transaction scoped to `businessId`. Rolls back if `fn` throws. */
  async withBusiness<T>(businessId: string, fn: (trx: Tx) => Promise<T>): Promise<T> {
    if (!UUID_RE.test(businessId)) throw new TypeError('businessId must be a UUID');
    return this.kysely.transaction().execute(async (trx) => {
      await sql`select set_config('app.business_id', ${businessId}, true)`.execute(trx);
      return fn(trx);
    });
  }

  /**
   * Finds which business and user own a login identifier (normalised email or phone) before any
   * business is known. This is the single deliberate exception to tenant scoping: it calls the
   * SECURITY DEFINER function auth_resolve_login (migration 0003), which answers one exact-match
   * question and returns two ids, never a password hash or any other column.
   */
  async resolveLogin(
    identifier: string,
  ): Promise<{ businessId: string; userId: string } | undefined> {
    const res = await sql<{
      business_id: string;
      user_id: string;
    }>`select business_id, user_id from auth_resolve_login(${identifier})`.execute(this.kysely);
    const row = res.rows[0];
    return row === undefined ? undefined : { businessId: row.business_id, userId: row.user_id };
  }

  /**
   * Every business id, for the scheduled worker (and nothing else). Like resolveLogin this is a
   * deliberate, narrow exception: the SECURITY DEFINER function alerts_list_businesses (migration
   * 0010) returns ids only. All work on a business then runs through withBusiness.
   */
  async listBusinessIds(): Promise<string[]> {
    const res = await sql<{
      business_id: string;
    }>`select business_id from alerts_list_businesses()`.execute(this.kysely);
    return res.rows.map((r) => r.business_id);
  }

  /** Liveness of the database connection, bounded by `timeoutMs`. */
  async ping(timeoutMs: number): Promise<void> {
    const query = sql`select 1`.execute(this.kysely);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('database ping timed out'));
      }, timeoutMs);
    });
    try {
      await Promise.race([query, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // a late result of the abandoned query must not become an unhandled rejection
      query.catch(() => undefined);
    }
  }

  /** Runs a read-only query on a plain pooled connection for operational checks (no tenant). */
  async queryOperational<T extends pg.QueryResultRow>(text: string): Promise<T[]> {
    const res = await this.pool.query<T>(text);
    return res.rows;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.kysely.destroy();
  }
}
