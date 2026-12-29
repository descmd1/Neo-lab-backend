import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MigrationError,
  loadMigrations,
  migrateDown,
  migrateUp,
  migrationStatus,
  resolveMigrationsDir,
} from '../../src/platform/database/migrator.js';
import { createTestDatabase, type TestDatabase } from '../support/test-db.js';

const dir = resolveMigrationsDir(undefined);
const root = path.resolve(import.meta.dirname, '../..');
const created: TestDatabase[] = [];

async function freshDb(migrate: boolean | string = false): Promise<TestDatabase> {
  const db = await createTestDatabase({ migrate });
  created.push(db);
  return db;
}
afterEach(async () => {
  await Promise.all(created.splice(0).map((d) => d.drop()));
});

async function schemaSnapshot(c: pg.Client): Promise<string> {
  const cols = await c.query<{ s: string }>(`
    SELECT table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' ||
           coalesce(column_default, '') AS s
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
    ORDER BY 1`);
  const cons = await c.query<{ s: string }>(`
    SELECT conrelid::regclass || ':' || conname || ':' || pg_get_constraintdef(oid) AS s
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1`);
  const idx = await c.query<{ s: string }>(
    `SELECT indexdef AS s FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
  );
  const trg = await c.query<{ s: string }>(
    `SELECT tgrelid::regclass || ':' || tgname AS s FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1`,
  );
  const pol = await c.query<{ s: string }>(
    `SELECT tablename || ':' || policyname || ':' || coalesce(qual, '') AS s FROM pg_policies ORDER BY 1`,
  );
  return [cols, cons, idx, trg, pol].map((r) => r.rows.map((x) => x.s).join('\n')).join('\n--\n');
}

async function tableNames(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ t: string }>(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`,
  );
  return r.rows.map((x) => x.t);
}

const ALL_MIGRATIONS = [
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
];

const EXPECTED_TABLES = [
  'alert',
  'alert_user_state',
  'app_user',
  'audit_log',
  'auth_session',
  'batch',
  'business',
  'business_directory',
  'category',
  'count_line',
  'count_review',
  'count_review_line',
  'count_session',
  'currency',
  'device',
  'device_discard_record',
  'expired_stock_approval',
  'invite',
  'login_identity',
  'mutation_receipt',
  'operator_account',
  'operator_audit',
  'operator_credential',
  'operator_credential_reset',
  'operator_request',
  'operator_session',
  'password_reset',
  'product',
  'purchase_order',
  'push_delivery',
  'push_delivery_attempt',
  'push_notice',
  'push_subscription',
  'refresh_token',
  'registration_invite',
  'schema_migrations',
  'stock_event',
  'supplier',
  'sync_conflict',
  'sync_state',
  'unit',
];

describe('migrations from an empty database', () => {
  it('apply cleanly, record themselves, and create every foundation table', async () => {
    const db = await freshDb(false);
    const c = await db.ownerClient();
    try {
      expect(await tableNames(c)).toEqual([]);
      const ran = await migrateUp(c, dir);
      expect(ran).toEqual(ALL_MIGRATIONS);
      expect(await tableNames(c)).toEqual(EXPECTED_TABLES);
      const status = await migrationStatus(c, dir);
      expect(status).toEqual({
        applied: ran,
        pending: [],
        current: true,
      });
      const currencies = await c.query<{ code: string; minor_unit_exponent: number }>(
        'SELECT code, minor_unit_exponent FROM currency ORDER BY code',
      );
      expect(currencies.rows.map((r) => r.code)).toEqual(['EUR', 'GBP', 'GHS', 'NGN', 'USD']);
      expect(currencies.rows.every((r) => r.minor_unit_exponent === 2)).toBe(true);
    } finally {
      await c.end();
    }
  });

  it('are idempotent: a second run applies nothing', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      expect(await migrateUp(c, dir)).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it('enable and force row-level security on every business-owned table', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      const r = await c.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(`
        SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND c.relname NOT IN (
            'currency', 'schema_migrations', 'login_identity', 'business_directory', 'operator_audit', 'registration_invite',
            'operator_account', 'operator_request', 'operator_credential', 'operator_session', 'operator_credential_reset'
          )
        ORDER BY 1`);
      // 29: 20 before 0009, +2 for 0009 count_review (DEF-028), +1 for 0010 expired_stock_approval,
      // +6 for 0011 alerts and push, +1 for 0017 device_discard_record
      expect(r.rows.length).toBe(30);
      for (const row of r.rows) {
        expect(row.relrowsecurity, row.relname).toBe(true);
        expect(row.relforcerowsecurity, row.relname).toBe(true);
      }
      // login_identity is the one deliberate exception: RLS is on with no policy (denies the
      // runtime role) and is not forced, so the SECURITY DEFINER lookup owner can read it
      const li = await c.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'login_identity'`,
      );
      expect(li.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
      const policies = await c.query(
        `SELECT 1 FROM pg_policies WHERE tablename = 'login_identity'`,
      );
      expect(policies.rowCount).toBe(0);
      // operator_audit is global and append-only: RLS on with no policy, not forced, and the
      // runtime role is also revoked (tested in operator.test.ts)
      const oa = await c.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'operator_audit'`,
      );
      expect(oa.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
      // operator accounts and two-person requests are global too, with the same protection
      for (const t of [
        'operator_account',
        'operator_request',
        'operator_credential',
        'operator_credential_reset',
        'operator_session',
      ]) {
        const g = await c.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
          'SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1',
          [t],
        );
        expect(g.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
      }
      // registration_invite is global by nature (it exists before any business); it holds hashes
      // only and is protected by column-level grants rather than RLS
      const ri = await c.query<{ relrowsecurity: boolean }>(
        `SELECT relrowsecurity FROM pg_class WHERE relname = 'registration_invite'`,
      );
      expect(ri.rows[0]).toEqual({ relrowsecurity: false });
    } finally {
      await c.end();
    }
  });

  it('every business-owned table has a business_id column (or is business itself)', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      const r = await c.query<{ table_name: string }>(`
        SELECT t.table_name FROM information_schema.tables t
        WHERE t.table_schema = 'public' AND t.table_name NOT IN (
          'currency', 'schema_migrations', 'business', 'registration_invite', 'operator_audit',
          'operator_account', 'operator_request', 'operator_credential', 'operator_session', 'operator_credential_reset'
        )
          AND NOT EXISTS (SELECT 1 FROM information_schema.columns c
            WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'business_id')`);
      expect(r.rows).toEqual([]);
    } finally {
      await c.end();
    }
  });
});

describe('upgrading a database that is at the 0009_count_review of main', () => {
  it('applies the renumbered 0010 to 0014 on top, and reverts them, keeping count review intact', async () => {
    const db = await freshDb(false);
    const c = await db.ownerClient();
    try {
      expect(await migrateUp(c, dir, { upTo: '0009_count_review' })).toHaveLength(9);
      expect((await tableNames(c)).includes('count_review')).toBe(true);
      expect((await tableNames(c)).includes('alert')).toBe(false);
      expect(await migrateUp(c, dir)).toEqual([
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
      expect(await migrateDown(c, dir, 11)).toEqual([
        '0020_discard_items',
        '0019_temporary_password',
        '0018_business_directory',
        '0017_device_discard_records',
        '0016_staff_direct_accounts',
        '0015_operator_credential_reset',
        '0014_operator_web_auth',
        '0013_operator_api',
        '0012_report_indexes',
        '0011_alerts_push',
        '0010_expired_stock_approval',
      ]);
      expect((await tableNames(c)).includes('count_review')).toBe(true);
      expect((await migrationStatus(c, dir)).applied.at(-1)).toBe('0009_count_review');
    } finally {
      await c.end();
    }
  });
});

describe('rollback', () => {
  it('up -> down -> up reproduces an identical schema', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      const before = await schemaSnapshot(c);
      expect(await migrateDown(c, dir, ALL_MIGRATIONS.length)).toEqual(
        [...ALL_MIGRATIONS].reverse(),
      );
      expect(await tableNames(c)).toEqual(['schema_migrations']);
      const fns = await c.query(`SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace`);
      expect(fns.rowCount).toBe(0);
      await migrateUp(c, dir);
      expect(await schemaSnapshot(c)).toBe(before);
    } finally {
      await c.end();
    }
  });

  it('each migration can be reverted on its own and re-applied', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      expect(await migrateDown(c, dir, 1)).toEqual(['0020_discard_items']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0019_temporary_password']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0018_business_directory']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0017_device_discard_records']);
      expect((await tableNames(c)).includes('device_discard_record')).toBe(false);
      expect((await tableNames(c)).includes('audit_log')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0016_staff_direct_accounts']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0015_operator_credential_reset']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0014_operator_web_auth']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0013_operator_api']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0012_report_indexes']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0011_alerts_push']);
      expect((await tableNames(c)).includes('alert')).toBe(false);
      expect(await migrateDown(c, dir, 1)).toEqual(['0010_expired_stock_approval']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0009_count_review']);
      expect((await tableNames(c)).includes('count_review')).toBe(false);
      expect((await tableNames(c)).includes('count_session')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0008_sync_changes']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0007_unit_immutability']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0006_operator_identity']);
      expect((await tableNames(c)).includes('operator_account')).toBe(false);
      expect((await tableNames(c)).includes('registration_invite')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0005_sync_api']);
      expect((await tableNames(c)).includes('sync_conflict')).toBe(false);
      expect((await tableNames(c)).includes('operator_audit')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0004_operator_access']);
      expect((await tableNames(c)).includes('registration_invite')).toBe(false);
      expect((await tableNames(c)).includes('login_identity')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0003_identity_access']);
      expect((await tableNames(c)).includes('login_identity')).toBe(false);
      expect((await tableNames(c)).includes('stock_event')).toBe(true);
      expect(await migrateDown(c, dir, 1)).toEqual(['0002_catalogue_inventory']);
      expect((await tableNames(c)).includes('stock_event')).toBe(false);
      expect((await tableNames(c)).includes('business')).toBe(true);
      await migrateUp(c, dir);
      expect((await tableNames(c)).includes('stock_event')).toBe(true);
      expect((await tableNames(c)).includes('login_identity')).toBe(true);
    } finally {
      await c.end();
    }
  });
});

describe('migration 0006 on a database that already holds 0004 data', () => {
  it('withdraws open unbound registration codes and operator reset codes, keeps history, and enforces the new rules', async () => {
    const db = await freshDb('0004_operator_access');
    const c = await db.ownerClient();
    try {
      const businessId = randomUUID();
      const userId = randomUUID();
      await c.query(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Mama Put', 'NGN', 'Africa/Lagos')`,
        [businessId],
      );
      await c.query(
        `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash)
         VALUES ($1, $2, 'owner', 'Ada', 'ada@example.com', $3)`,
        [userId, businessId, 'x'.repeat(40)],
      );
      // legacy rows: an open unbound code, an open bound one, a used unbound one
      const hash = (n: string): string => n.repeat(64);
      const insertInvite = (h: string, email: string | null, used: boolean): Promise<unknown> =>
        c.query(
          `INSERT INTO registration_invite
             (token_hash, note, bound_email, created_by_operator, created_at, expires_at, used_at, used_business_id)
           VALUES ($1, 'legacy', $2, 'old@host', now(), now() + interval '30 days', $3, $4)`,
          [h, email, used ? new Date() : null, used ? businessId : null],
        );
      await insertInvite(hash('a'), null, false);
      await insertInvite(hash('b'), 'bound@example.com', false);
      await insertInvite(hash('c'), null, true);
      // a reset code issued by the single-operator command of 0004
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      await c.query(
        `INSERT INTO password_reset (business_id, user_id, token_hash, created_by, issued_by_operator, created_at, expires_at)
         VALUES ($1, $2, $3, NULL, true, now(), now() + interval '1 day')`,
        [businessId, userId, hash('d')],
      );
      await c.query('COMMIT');

      expect(await migrateUp(c, dir, { upTo: '0008_sync_changes' })).toEqual([
        '0005_sync_api',
        '0006_operator_identity',
        '0007_unit_immutability',
        '0008_sync_changes',
      ]);

      const state = await c.query<{ token_hash: string; revoked: boolean; used: boolean }>(
        `SELECT token_hash, revoked_at IS NOT NULL AS revoked, used_at IS NOT NULL AS used
           FROM registration_invite ORDER BY token_hash`,
      );
      expect(state.rows).toEqual([
        { token_hash: hash('a'), revoked: true, used: false }, // open and unbound: withdrawn
        { token_hash: hash('b'), revoked: false, used: false }, // bound: untouched
        { token_hash: hash('c'), revoked: false, used: true }, // history: untouched
      ]);
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const reset = await c.query<{ used: boolean }>(
        'SELECT used_at IS NOT NULL AS used FROM password_reset WHERE business_id = $1',
        [businessId],
      );
      await c.query('COMMIT');
      expect(reset.rows).toEqual([{ used: true }]); // issued by one person, so it is spent

      // the new rules apply to every new row
      await expect(insertInvite(hash('e'), null, false)).rejects.toMatchObject({
        code: '23514',
        constraint: 'registration_invite_email_required',
      });
      await expect(
        c.query(
          `INSERT INTO registration_invite (token_hash, note, bound_email, created_by_operator, created_at, expires_at)
           VALUES ($1, 'x', 'new@example.com', 'x', now(), now() + interval '1 day')`,
          [hash('f')],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'registration_invite_operator_required',
      });
    } finally {
      await c.end();
    }
  });
});

describe('migration 0006 on a database that already holds main 0005_sync_api data', () => {
  it('keeps every 0005 row, applies only 0006, enforces the new rules and reverts cleanly', async () => {
    const db = await freshDb('0005_sync_api');
    const c = await db.ownerClient();
    try {
      const businessId = randomUUID();
      const userId = randomUUID();
      const supplierId = randomUUID();
      const productId = randomUUID();
      const poId = randomUUID();
      await c.query(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Mama Put', 'NGN', 'Africa/Lagos')`,
        [businessId],
      );
      await c.query(
        `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash)
         VALUES ($1, $2, 'owner', 'Ada', 'ada@example.com', $3)`,
        [userId, businessId, 'x'.repeat(40)],
      );
      // rows only the 0005 sync API schema can hold
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      await c.query(
        `INSERT INTO supplier (id, business_id, name, phone, lead_time_days, note) VALUES ($1, $2, 'Mama Ngozi', '0801', 3, 'cash')`,
        [supplierId, businessId],
      );
      await c.query(
        `INSERT INTO product (id, business_id, name, is_favourite, photo_url) VALUES ($1, $2, 'Rice', true, 'data:image/jpeg;base64,AAAA')`,
        [productId, businessId],
      );
      await c.query(
        `INSERT INTO unit (business_id, product_id, label, factor, is_base, is_default_sale, allow_fraction)
         VALUES ($1, $2, 'kg', 1, true, true, true)`,
        [businessId, productId],
      );
      await c.query(
        `INSERT INTO purchase_order (id, business_id, supplier_id, status, lines) VALUES ($1, $2, $3, 'draft', '[{"p":1}]')`,
        [poId, businessId, supplierId],
      );
      await c.query(
        `INSERT INTO sync_conflict (business_id, kind, product_id, message) VALUES ($1, 'negative_stock', $2, 'oversold')`,
        [businessId, productId],
      );
      await c.query(
        `INSERT INTO mutation_receipt (business_id, idempotency_key, kind, user_id) VALUES ($1, 'k-1', 'product', $2)`,
        [businessId, userId],
      );
      // event model of 0005: a sale, the void that reverses it, and one counted product
      // (payload shapes as in src/modules/inventory/schemas.ts)
      const deviceId = randomUUID();
      const saleId = randomUUID();
      const voidId = randomUUID();
      const countId = randomUUID();
      await c.query(
        `INSERT INTO device (id, business_id, user_id, label) VALUES ($1, $2, $3, 'till')`,
        [deviceId, businessId, userId],
      );
      const insertEvent = (
        id: string,
        type: string,
        payload: object,
        seq: number,
        reverses: string | null,
      ): Promise<unknown> =>
        c.query(
          `INSERT INTO stock_event
             (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq, reverses_event_id)
           VALUES ($1, $2, $1, $3, $4, $5, $6, $7, now(), $8, $9)`,
          [
            id,
            businessId,
            deviceId,
            userId,
            type,
            productId,
            JSON.stringify(payload),
            seq,
            reverses,
          ],
        );
      const unitId = randomUUID();
      await insertEvent(
        saleId,
        'sale',
        { unitId, qty: 2, qtyBase: 2, unitPriceMinor: 150000, totalMinor: 300000 },
        1,
        null,
      );
      await insertEvent(voidId, 'sale_void', { saleEventId: saleId }, 2, saleId);
      await insertEvent(
        countId,
        'count',
        { countSessionId: 'c-1', expectedBase: 5, countedBase: 4, unitId, countedQty: 4 },
        3,
        null,
      );
      await c.query('UPDATE sync_state SET last_seq = 3 WHERE business_id = $1', [businessId]);
      await c.query('COMMIT');
      // a legacy unbound registration code from 0004 is also present
      const hash = 'a'.repeat(64);
      await c.query(
        `INSERT INTO registration_invite (token_hash, note, bound_email, created_by_operator, created_at, expires_at)
         VALUES ($1, 'legacy', NULL, 'old@host', now(), now() + interval '30 days')`,
        [hash],
      );

      expect(await migrateUp(c, dir, { upTo: '0008_sync_changes' })).toEqual([
        '0006_operator_identity',
        '0007_unit_immutability',
        '0008_sync_changes',
      ]);

      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const counts = await c.query<{ t: string; n: string }>(`
        SELECT 'supplier' t, count(*) n FROM supplier WHERE phone = '0801' AND lead_time_days = 3
        UNION ALL SELECT 'product', count(*) FROM product WHERE is_favourite AND photo_url IS NOT NULL
        UNION ALL SELECT 'unit', count(*) FROM unit WHERE is_default_sale AND allow_fraction
        UNION ALL SELECT 'purchase_order', count(*) FROM purchase_order WHERE id = '${poId}'
        UNION ALL SELECT 'sync_conflict', count(*) FROM sync_conflict WHERE message = 'oversold'
        UNION ALL SELECT 'mutation_receipt', count(*) FROM mutation_receipt WHERE idempotency_key = 'k-1'`);
      await c.query('COMMIT');
      expect(counts.rows.map((r) => [r.t, Number(r.n)])).toEqual([
        ['supplier', 1],
        ['product', 1],
        ['unit', 1],
        ['purchase_order', 1],
        ['sync_conflict', 1],
        ['mutation_receipt', 1],
      ]);
      // the stock event log is untouched: same rows, same order, same payloads, link intact
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const events = await c.query<{
        id: string;
        type: string;
        seq: string;
        reverses_event_id: string | null;
        payload: Record<string, unknown>;
      }>(
        `SELECT id, type, seq, reverses_event_id, payload FROM stock_event WHERE business_id = $1 ORDER BY seq`,
        [businessId],
      );
      const lastSeq = await c.query<{ last_seq: string }>('SELECT last_seq FROM sync_state');
      await c.query('COMMIT');
      expect(events.rows.map((r) => [r.id, r.type, Number(r.seq), r.reverses_event_id])).toEqual([
        [saleId, 'sale', 1, null],
        [voidId, 'sale_void', 2, saleId],
        [countId, 'count', 3, null],
      ]);
      expect(events.rows[1]?.payload).toEqual({ saleEventId: saleId });
      expect(events.rows[2]?.payload).toMatchObject({ countedBase: 4, expectedBase: 5 });
      expect(Number(lastSeq.rows[0]?.last_seq)).toBe(3);
      // still append-only after the upgrade
      await expect(
        c.query(`UPDATE stock_event SET seq = seq + 10 WHERE id = $1`, [saleId]),
      ).rejects.toMatchObject({
        code: 'AF001',
      });
      // and the 0005 event types are still accepted
      await insertEvent(
        randomUUID(),
        'count',
        { countSessionId: 'c-2', expectedBase: 4, countedBase: 4, unitId, countedQty: 4 },
        4,
        null,
      );

      const invite = await c.query<{ revoked: boolean }>(
        'SELECT revoked_at IS NOT NULL AS revoked FROM registration_invite WHERE token_hash = $1',
        [hash],
      );
      expect(invite.rows).toEqual([{ revoked: true }]);
      await expect(
        c.query(
          `INSERT INTO registration_invite (token_hash, note, bound_email, created_by_operator, created_at, expires_at)
           VALUES ($1, 'x', NULL, 'x', now(), now() + interval '1 day')`,
          ['b'.repeat(64)],
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'registration_invite_email_required' });
      const status = await migrationStatus(c, dir);
      expect(status.applied.slice(-4)).toEqual([
        '0005_sync_api',
        '0006_operator_identity',
        '0007_unit_immutability',
        '0008_sync_changes',
      ]);
      expect(status.pending).toEqual([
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
      ]); // pinned at 0008 above

      // reverting 0008, 0007 and 0006 leaves main's 0005 schema and its data in place
      expect(await migrateDown(c, dir, 3)).toEqual([
        '0008_sync_changes',
        '0007_unit_immutability',
        '0006_operator_identity',
      ]);
      const left = await c.query('SELECT count(*)::int AS n FROM purchase_order');
      expect(left.rows[0]).toEqual({ n: 1 });
      const eventsLeft = await c.query('SELECT count(*)::int AS n FROM stock_event');
      expect(eventsLeft.rows[0]).toEqual({ n: 4 });
      expect((await tableNames(c)).includes('operator_account')).toBe(false);
    } finally {
      await c.end();
    }
  });
});

describe('migration from the immediately previous schema version', () => {
  it('preserves existing data, backfills sync_state and activates the new constraints', async () => {
    const db = await freshDb('0001_tenancy_identity');
    const c = await db.ownerClient();
    try {
      expect(await tableNames(c)).toEqual([
        'app_user',
        'business',
        'currency',
        'device',
        'schema_migrations',
      ]);

      // data written under schema version 1
      const businessId = randomUUID();
      const userId = randomUUID();
      const deviceId = randomUUID();
      await c.query(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Mama Put', 'NGN', 'Africa/Lagos')`,
        [businessId],
      );
      await c.query(
        `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash)
         VALUES ($1, $2, 'owner', 'Ada', 'ada@example.com', $3)`,
        [userId, businessId, 'x'.repeat(40)],
      );
      await c.query(
        `INSERT INTO device (id, business_id, user_id, label) VALUES ($1, $2, $3, 'till')`,
        [deviceId, businessId, userId],
      );

      // upgrade to the latest version
      expect(await migrateUp(c, dir, { upTo: '0008_sync_changes' })).toEqual([
        '0002_catalogue_inventory',
        '0003_identity_access',
        '0004_operator_access',
        '0005_sync_api',
        '0006_operator_identity',
        '0007_unit_immutability',
        '0008_sync_changes',
      ]);

      // the user created before identity existed can still be found by the login lookup
      const li = await c.query<{ identifier: string; business_id: string; user_id: string }>(
        'SELECT identifier, business_id, user_id FROM login_identity',
      );
      expect(li.rows).toEqual([
        { identifier: 'ada@example.com', business_id: businessId, user_id: userId },
      ]);
      const resolved = await c.query('SELECT business_id, user_id FROM auth_resolve_login($1)', [
        ' Ada@Example.com ',
      ]);
      expect(resolved.rows).toEqual([{ business_id: businessId, user_id: userId }]);

      const biz = await c.query('SELECT name, currency, timezone FROM business WHERE id = $1', [
        businessId,
      ]);
      expect(biz.rows).toEqual([{ name: 'Mama Put', currency: 'NGN', timezone: 'Africa/Lagos' }]);
      expect((await c.query('SELECT 1 FROM app_user WHERE id = $1', [userId])).rowCount).toBe(1);
      expect((await c.query('SELECT 1 FROM device WHERE id = $1', [deviceId])).rowCount).toBe(1);

      const sync = await c.query(
        'SELECT last_seq::text, last_change_seq::text FROM sync_state WHERE business_id = $1',
        [businessId],
      );
      expect(sync.rows).toEqual([{ last_seq: '0', last_change_seq: '0' }]);

      // the old rows are usable by the new tables
      const productId = randomUUID();
      await c.query(`INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Garri')`, [
        productId,
        businessId,
      ]);
      await c.query(
        `INSERT INTO stock_event (business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
         VALUES ($1, $2, $3, $4, 'sale', $5, '{}', now(), 1)`,
        [businessId, randomUUID(), deviceId, userId, productId],
      );
      // and the new currency guard now protects the pre-existing business
      await expect(
        c.query(`UPDATE business SET currency = 'USD' WHERE id = $1`, [businessId]),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await c.end();
    }
  });

  it('a database upgraded step by step has the same schema as one migrated in one go', async () => {
    const stepped = await freshDb('0001_tenancy_identity');
    const direct = await freshDb(true);
    const a = await stepped.ownerClient();
    const b = await direct.ownerClient();
    try {
      await migrateUp(a, dir);
      expect(await schemaSnapshot(a)).toBe(await schemaSnapshot(b));
    } finally {
      await a.end();
      await b.end();
    }
  });
});

describe('migration 0008 (sync changes)', () => {
  it('keeps existing rows at change_seq 0, numbers later writes, and reverts removing only the new flags', async () => {
    const db = await freshDb('0007_unit_immutability');
    const c = await db.ownerClient();
    try {
      const businessId = randomUUID();
      const oldProduct = randomUUID();
      await c.query(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Mama Put', 'NGN', 'Africa/Lagos')`,
        [businessId],
      );
      await c.query(`INSERT INTO sync_state (business_id) VALUES ($1) ON CONFLICT DO NOTHING`, [
        businessId,
      ]);
      await c.query(`INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Garri')`, [
        oldProduct,
        businessId,
      ]);
      await c.query(
        `INSERT INTO sync_conflict (business_id, kind, product_id, message) VALUES ($1, 'negative_stock', $2, 'old')`,
        [businessId, oldProduct],
      );

      expect(await migrateUp(c, dir, { upTo: '0008_sync_changes' })).toEqual(['0008_sync_changes']);
      const before = await c.query<{ change_seq: string }>(
        'SELECT change_seq FROM product WHERE id = $1',
        [oldProduct],
      );
      expect(before.rows).toEqual([{ change_seq: '0' }]);

      // later writes are numbered from the business counter, one step each
      const newProduct = randomUUID();
      await c.query(`INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Beans')`, [
        newProduct,
        businessId,
      ]);
      await c.query(`UPDATE product SET name = 'Beans 2' WHERE id = $1`, [newProduct]);
      const seq = await c.query<{ change_seq: string }>(
        'SELECT change_seq FROM product WHERE id = $1',
        [newProduct],
      );
      expect(seq.rows).toEqual([{ change_seq: '2' }]);
      const counter = await c.query<{ last_change_seq: string }>(
        'SELECT last_change_seq FROM sync_state WHERE business_id = $1',
        [businessId],
      );
      expect(counter.rows).toEqual([{ last_change_seq: '2' }]);

      // the two new kinds are accepted, an unknown one is not
      for (const kind of ['clock_suspect', 'unit_mismatch'])
        await c.query(
          'INSERT INTO sync_conflict (business_id, kind, product_id, message) VALUES ($1, $2, $3, $4)',
          [businessId, kind, newProduct, 'new'],
        );
      await expect(
        c.query(
          "INSERT INTO sync_conflict (business_id, kind, product_id, message) VALUES ($1, 'bogus', $2, 'x')",
          [businessId, newProduct],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      expect(await migrateDown(c, dir, 1)).toEqual(['0008_sync_changes']);
      const left = await c.query<{ kind: string }>('SELECT kind FROM sync_conflict');
      expect(left.rows).toEqual([{ kind: 'negative_stock' }]);
      const cols = await c.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'product' AND column_name = 'change_seq'`,
      );
      expect(cols.rowCount).toBe(0);
      const products = await c.query('SELECT 1 FROM product WHERE business_id = $1', [businessId]);
      expect(products.rowCount).toBe(2);
    } finally {
      await c.end();
    }
  });
});

describe('migration 0009 (count review, DEF-028)', () => {
  it('keeps every 0008 row, adds the review tables with their guards, and reverts leaving stock events', async () => {
    const db = await freshDb('0008_sync_changes');
    const c = await db.ownerClient();
    try {
      const businessId = randomUUID();
      const userId = randomUUID();
      const deviceId = randomUUID();
      const productId = randomUUID();
      const unitId = randomUUID();
      const eventId = randomUUID();
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      await c.query(
        `INSERT INTO business (id, name, currency, timezone) VALUES ($1, 'Mama Put', 'NGN', 'Africa/Lagos')`,
        [businessId],
      );
      await c.query(
        `INSERT INTO app_user (id, business_id, role, display_name, email, password_hash)
         VALUES ($1, $2, 'owner', 'Ada', $3, $4)`,
        [userId, businessId, `ada-${businessId}@example.com`, 'x'.repeat(40)],
      );
      await c.query(`INSERT INTO device (id, business_id, user_id) VALUES ($1, $2, $3)`, [
        deviceId,
        businessId,
        userId,
      ]);
      await c.query(`INSERT INTO product (id, business_id, name) VALUES ($1, $2, 'Garri')`, [
        productId,
        businessId,
      ]);
      await c.query(
        `INSERT INTO unit (id, business_id, product_id, label, factor, is_base) VALUES ($1, $2, $3, 'kg', 1, true)`,
        [unitId, businessId, productId],
      );
      await c.query(
        `INSERT INTO stock_event (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
         VALUES ($1, $2, $1, $3, $4, 'count', $5, $6, now(), 1)`,
        [
          eventId,
          businessId,
          deviceId,
          userId,
          productId,
          JSON.stringify({
            countSessionId: 'old',
            expectedBase: 0,
            countedBase: 5,
            unitId,
            countedQty: 5,
          }),
        ],
      );
      await c.query('COMMIT');

      expect(await migrateUp(c, dir, { upTo: '0009_count_review' })).toEqual(['0009_count_review']);

      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const kept = await c.query('SELECT 1 FROM stock_event WHERE id = $1', [eventId]);
      expect(kept.rowCount).toBe(1);
      const reviewId = randomUUID();
      await c.query(
        `INSERT INTO count_review (id, business_id, counted_by_user_id, device_id, scope, started_at, submitted_at)
         VALUES ($1, $2, $3, $4, 'partial', now() - interval '1 hour', now())`,
        [reviewId, businessId, userId, deviceId],
      );
      await c.query(
        `INSERT INTO count_review_line (business_id, count_review_id, product_id, unit_id, counted_qty, counted_base, expected_base, counted_at)
         VALUES ($1, $2, $3, $4, '0.125', '0.125', '-1', now())`,
        [businessId, reviewId, productId, unitId],
      );
      const line = await c.query<{ counted_qty: string }>(
        'SELECT counted_qty FROM count_review_line WHERE count_review_id = $1',
        [reviewId],
      );
      expect(line.rows).toEqual([{ counted_qty: '0.125000' }]);
      await c.query('COMMIT');

      expect(await migrateDown(c, dir, 1)).toEqual(['0009_count_review']);
      expect((await tableNames(c)).includes('count_review')).toBe(false);
      expect((await tableNames(c)).includes('count_review_line')).toBe(false);
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
      const after = await c.query('SELECT 1 FROM stock_event WHERE business_id = $1', [businessId]);
      expect(after.rowCount).toBe(1); // stock events are never touched by the revert
      await c.query('COMMIT');
      const idx = await c.query(
        `SELECT 1 FROM pg_indexes WHERE indexname = 'stock_event_one_count_per_review_line'`,
      );
      expect(idx.rowCount).toBe(0);
    } finally {
      await c.end();
    }
  });
});

describe('migration 0015 once credential resets exist', () => {
  it('refuses to roll back past signed history, and rolls back cleanly when none exists', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      // work on 0015 directly: take the later 0018, 0017 and 0016 off first
      expect(await migrateDown(c, dir, 1)).toEqual(['0020_discard_items']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0019_temporary_password']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0018_business_directory']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0017_device_discard_records']);
      expect(await migrateDown(c, dir, 1)).toEqual(['0016_staff_direct_accounts']);
      // nothing used yet: 0015 reverts and re-applies
      expect(await migrateDown(c, dir, 1)).toEqual(['0015_operator_credential_reset']);
      expect(await migrateUp(c, dir, { upTo: '0015_operator_credential_reset' })).toEqual([
        '0015_operator_credential_reset',
      ]);
      // a credential-reset request exists (written directly here): the down migration must refuse
      const op = await c.query<{ id: string }>(
        `INSERT INTO operator_account (handle, display_name, public_key, fingerprint, created_at, added_via)
         VALUES ('down.test', 'Down Test', 'MCowBQYDK2VwAyEA' || repeat('A', 43) || '=', repeat('a', 64), now(), 'bootstrap') RETURNING id`,
      );
      const id = op.rows[0]?.id ?? '';
      await c.query(
        `INSERT INTO operator_request (kind, requester_id, created_at, expires_at, reason, verification_channel, target_operator_id, requester_payload, requester_signature)
         VALUES ('credential_reset', $1, now(), now() + interval '1 day', 'r', 'call', $1, 'p', 's')`,
        [id],
      );
      await expect(migrateDown(c, dir, 1)).rejects.toMatchObject({ code: 'AF002' });
      // the refusal left the schema and the history intact
      expect((await migrationStatus(c, dir)).applied.at(-1)).toBe('0015_operator_credential_reset');
      expect(
        (await c.query("SELECT 1 FROM operator_request WHERE kind = 'credential_reset'")).rowCount,
      ).toBe(1);
    } finally {
      await c.end();
    }
  });
});

describe('migration safety', () => {
  it('detects a migration edited after it was applied', async () => {
    const db = await freshDb(true);
    const c = await db.ownerClient();
    try {
      await c.query(
        `UPDATE schema_migrations SET checksum = 'tampered' WHERE name = '0001_tenancy_identity'`,
      );
      await expect(migrateUp(c, dir)).rejects.toThrow(MigrationError);
      await expect(migrateUp(c, dir)).rejects.toThrow(/modified after it was applied/);
      expect((await migrationStatus(c, dir)).current).toBe(false);
    } finally {
      await c.end();
    }
  });

  it('rolls back a failing migration completely and leaves earlier ones recorded', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'afro-bad-mig-'));
    try {
      const files: Record<string, string> = {
        '0001_ok.up.sql': 'CREATE TABLE ok_table (id int);',
        '0001_ok.down.sql': 'DROP TABLE ok_table;',
        '0002_bad.up.sql': 'CREATE TABLE half_made (id int); SELECT 1/0;',
        '0002_bad.down.sql': 'DROP TABLE half_made;',
      };
      for (const [n, body] of Object.entries(files)) await writeFile(path.join(tmp, n), body);
      const db = await freshDb(false);
      const c = await db.ownerClient();
      try {
        await expect(migrateUp(c, tmp)).rejects.toMatchObject({ code: '22012' });
        const tables = await tableNames(c);
        expect(tables).toContain('ok_table');
        expect(tables).not.toContain('half_made');
        const rec = await c.query('SELECT name FROM schema_migrations');
        expect(rec.rows).toEqual([{ name: '0001_ok' }]);
      } finally {
        await c.end();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('serialises concurrent migrators with an advisory lock (no double apply)', async () => {
    const db = await freshDb(false);
    const [a, b] = await Promise.all([db.ownerClient(), db.ownerClient()]);
    try {
      const [ra, rb] = await Promise.all([migrateUp(a, dir), migrateUp(b, dir)]);
      expect([ra.length, rb.length].sort()).toEqual([0, ALL_MIGRATIONS.length]);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it('the committed migration files are the ones the loader returns (no stray files)', async () => {
    const all = await loadMigrations(dir);
    expect(all).toHaveLength(ALL_MIGRATIONS.length);
    const upSql = await readFile(
      path.join(root, 'migrations', '0001_tenancy_identity.up.sql'),
      'utf8',
    );
    expect(upSql).toContain('UTC');
  });
});

describe('runtime role privileges', () => {
  it('is not a superuser and cannot bypass row-level security', async () => {
    const db = await freshDb(true);
    const c = await db.appClient();
    try {
      const r = await c.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
      );
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    } finally {
      await c.end();
    }
  });

  it('can read but not write migration bookkeeping or reference data, and cannot alter stock events', async () => {
    const db = await freshDb(true);
    const c = await db.appClient();
    try {
      expect((await c.query('SELECT name FROM schema_migrations')).rowCount).toBe(
        ALL_MIGRATIONS.length,
      );
      await expect(c.query(`DELETE FROM schema_migrations`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        c.query(`INSERT INTO schema_migrations (name, checksum) VALUES ('x', 'y')`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`INSERT INTO currency VALUES ('JPY', 0, 'Yen')`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(c.query(`UPDATE stock_event SET type = 'sale'`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(c.query(`DELETE FROM stock_event`)).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`TRUNCATE stock_event`)).rejects.toMatchObject({ code: '42501' });
      await expect(c.query('DROP TABLE product')).rejects.toMatchObject({ code: '42501' });
      // 0009 (DEF-028): a count review is only ever decided, never deleted; its lines never change
      await expect(c.query(`DELETE FROM count_review`)).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`TRUNCATE count_review`)).rejects.toMatchObject({ code: '42501' });
      for (const stmt of [
        `UPDATE count_review_line SET counted_qty = 0`,
        `DELETE FROM count_review_line`,
        `TRUNCATE count_review_line`,
      ])
        await expect(c.query(stmt), stmt).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.end();
    }
  });
});
