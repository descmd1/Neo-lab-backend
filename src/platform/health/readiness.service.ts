import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { Database } from '../database/database.js';
import { loadMigrations, resolveMigrationsDir, type Migration } from '../database/migrator.js';
import { evaluateReadiness, type ReadinessChecks, type ReadinessResult } from './readiness.js';

@Injectable()
export class ReadinessService {
  private expected: Promise<Migration[]> | undefined;

  constructor(
    private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** The migration files shipped with this build (read once). */
  private expectedMigrations(): Promise<Migration[]> {
    this.expected ??= loadMigrations(resolveMigrationsDir(this.config.migrationsDir));
    return this.expected;
  }

  async check(): Promise<ReadinessResult> {
    const checks: ReadinessChecks = {
      database: 'down',
      migrations: 'unknown',
      databaseRole: 'unknown',
    };
    try {
      await this.db.ping(this.config.readinessTimeoutMs);
      checks.database = 'up';
    } catch {
      return evaluateReadiness(checks, { enforceSafeRole: this.config.isProductionLike });
    }

    try {
      const expected = await this.expectedMigrations();
      const applied = await this.db.queryOperational<{ name: string; checksum: string }>(
        `SELECT name, checksum FROM schema_migrations ORDER BY name`,
      );
      const same =
        applied.length === expected.length &&
        applied.every(
          (a, i) => a.name === expected[i]?.name && a.checksum === expected[i].checksum,
        );
      checks.migrations = same ? 'current' : 'pending';
    } catch {
      // table missing (never migrated) or files unreadable: not ready, details stay in logs
      checks.migrations = 'pending';
    }

    try {
      const rows = await this.db.queryOperational<{ unsafe: boolean }>(
        `SELECT (rolsuper OR rolbypassrls) AS unsafe FROM pg_roles WHERE rolname = current_user`,
      );
      checks.databaseRole = rows[0] === undefined ? 'unknown' : rows[0].unsafe ? 'unsafe' : 'ok';
    } catch {
      checks.databaseRole = 'unknown';
    }
    return evaluateReadiness(checks, { enforceSafeRole: this.config.isProductionLike });
  }
}
