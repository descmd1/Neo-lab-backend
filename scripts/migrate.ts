import pg from 'pg';
import { ConfigError, parseConfig } from '../src/platform/config/env.schema.js';
import {
  grantRuntimeRole,
  migrateDown,
  migrateUp,
  migrationStatus,
  resolveMigrationsDir,
} from '../src/platform/database/migrator.js';

/**
 * Usage: node dist/scripts/migrate.js <up|down|status> [steps]
 *
 * Connects with MIGRATION_DATABASE_URL (the schema-owner role) when set, otherwise DATABASE_URL.
 * After `up`, if APP_DB_ROLE is set, the runtime role is granted its privileges (idempotent).
 * `down` is refused in staging and production.
 */
async function main(): Promise<void> {
  const [command = 'status', stepsArg] = process.argv.slice(2);
  const env = process.env;
  const url = env.MIGRATION_DATABASE_URL ?? env.DATABASE_URL;
  const config = parseConfig({ ...env, DATABASE_URL: url });
  const dir = resolveMigrationsDir(config.migrationsDir);

  const client = new pg.Client({
    connectionString: config.database.url,
    ssl:
      config.database.ssl === 'disable'
        ? false
        : { rejectUnauthorized: config.database.ssl === 'verify-full' },
  });
  await client.connect();
  try {
    if (command === 'up') {
      const ran = await migrateUp(client, dir);
      process.stdout.write(
        ran.length === 0 ? 'No pending migrations.\n' : `Applied: ${ran.join(', ')}\n`,
      );
      const role = env.APP_DB_ROLE;
      if (role !== undefined && role !== '') {
        await grantRuntimeRole(client, role);
        process.stdout.write(`Granted runtime privileges to role ${role}.\n`);
      }
    } else if (command === 'down') {
      if (config.isProductionLike) throw new Error('Refusing to roll back in staging/production.');
      const ran = await migrateDown(client, dir, stepsArg === undefined ? 1 : Number(stepsArg));
      process.stdout.write(`Reverted: ${ran.join(', ') || 'nothing'}\n`);
    } else if (command === 'status') {
      const s = await migrationStatus(client, dir);
      process.stdout.write(
        `Applied: ${s.applied.join(', ') || '-'}\nPending: ${s.pending.join(', ') || '-'}\n`,
      );
      if (!s.current) process.exitCode = 1;
    } else {
      throw new Error(`Unknown command "${command}". Use up, down or status.`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  // never print the connection string; pg errors may contain host names only
  const message =
    err instanceof ConfigError ? err.message : err instanceof Error ? err.message : 'failed';
  process.stderr.write(`Migration failed: ${message}\n`);
  process.exit(1);
});
