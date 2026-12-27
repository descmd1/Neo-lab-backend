import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMigrations, MigrationError, resolveMigrationsDir } from './migrator.js';

const dirs: string[] = [];
async function dirWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'afro-mig-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('loadMigrations', () => {
  it('loads the repository migrations in order with checksums', async () => {
    const all = await loadMigrations(resolveMigrationsDir(undefined));
    expect(all.map((m) => m.name)).toEqual([
      '0001_tenancy_identity',
      '0002_catalogue_inventory',
      '0003_identity_access',
      '0004_operator_access',
      '0005_sync_api',
      '0006_operator_identity',
      '0007_unit_immutability',
      '0008_sync_changes',
      '0009_count_review',
      '0010_expired_stock_approval',
      '0011_alerts_push',
      '0012_report_indexes',
      '0013_operator_api',
      '0014_operator_web_auth',
      '0015_operator_credential_reset',
      '0016_staff_direct_accounts',
      '0017_device_discard_records',
      '0018_business_directory',
      '0019_temporary_password',
      '0020_discard_items',
    ]);
    expect(all.every((m) => /^[0-9a-f]{64}$/.test(m.checksum))).toBe(true);
    expect(all[0]?.up).toContain('CREATE TABLE business');
    expect(all[0]?.down).toContain('DROP TABLE business');
  });

  it('computes a stable checksum that changes with the up file', async () => {
    const a = await dirWith({ '0001_a.up.sql': 'select 1;', '0001_a.down.sql': 'select 2;' });
    const b = await dirWith({ '0001_a.up.sql': 'select 1;', '0001_a.down.sql': 'select 3;' });
    const c = await dirWith({ '0001_a.up.sql': 'select 9;', '0001_a.down.sql': 'select 2;' });
    const [ma, mb, mc] = await Promise.all([a, b, c].map((d) => loadMigrations(d)));
    expect(ma?.[0]?.checksum).toBe(mb?.[0]?.checksum);
    expect(ma?.[0]?.checksum).not.toBe(mc?.[0]?.checksum);
  });

  it('rejects a migration without a down file', async () => {
    const dir = await dirWith({ '0001_a.up.sql': 'select 1;' });
    await expect(loadMigrations(dir)).rejects.toThrow(MigrationError);
  });

  it('rejects unrecognised file names', async () => {
    const dir = await dirWith({ 'init.sql': 'select 1;' });
    await expect(loadMigrations(dir)).rejects.toThrow(/Unrecognised/);
  });

  it('rejects gaps in the version sequence', async () => {
    const dir = await dirWith({
      '0001_a.up.sql': 'select 1;',
      '0001_a.down.sql': 'select 1;',
      '0003_c.up.sql': 'select 1;',
      '0003_c.down.sql': 'select 1;',
    });
    await expect(loadMigrations(dir)).rejects.toThrow(/contiguous/);
  });
});
