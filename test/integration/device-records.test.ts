import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeviceRecordRetention } from '../../src/modules/tenancy/device-record-retention.js';
import {
  migrateDown,
  migrateUp,
  resolveMigrationsDir,
} from '../../src/platform/database/migrator.js';
import { startApi, type Api, type Session, type Tenant } from '../support/api.js';

/** D-079: what is kept of changes thrown away on a phone, for how long, and who may see it. */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

async function sql<R extends object>(text: string, values: unknown[] = []): Promise<R[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<R>(text, values)).rows;
  } finally {
    await c.end();
  }
}
const scalar = async (text: string, values: unknown[] = []): Promise<number> =>
  Number((await sql<{ n: string }>(text, values))[0]?.n);
const details = (businessId: string) =>
  scalar('SELECT count(*) AS n FROM device_discard_record WHERE business_id = $1', [businessId]);
const summaries = (businessId: string) =>
  scalar(
    `SELECT count(*) AS n FROM audit_log
      WHERE business_id = $1 AND action = 'device.changes_discarded'`,
    [businessId],
  );
const statuses = (responses: { statusCode: number }[]) => responses.map((r) => r.statusCode).sort();

const saleItem = (extra: Record<string, unknown> = {}) => ({
  kind: 'sale',
  id: randomUUID(),
  qty: 2,
  unitName: 'bottle',
  occurredAt: new Date().toISOString(),
  ...extra,
});
const record = (t: Tenant, by: { user: { id: string } }, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  businessId: t.businessId,
  action: 'outbox.discard',
  byUserId: by.user.id,
  ofUserId: by.user.id,
  counts: { sale: 1 },
  items: [saleItem()],
  ...extra,
});
const post = (who: Session | undefined, body: object, on: Api = api) =>
  on.call('POST', '/audit/device-records', {
    ...(who === undefined ? {} : { token: who.accessToken }),
    body,
    headers: { 'idempotency-key': randomUUID() },
  });
const read = (who: Session, recordId: string, on: Api = api) =>
  on.call('GET', `/audit/device-records/${recordId}`, { token: who.accessToken });
interface Detail {
  deviceId: string;
  items: Record<string, unknown>[];
}

async function shop() {
  const t = await api.register();
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  return { t, attendant, manager };
}
async function addProduct(t: Tenant, name: string) {
  const id = randomUUID();
  const unitId = randomUUID();
  const res = await api.call('POST', '/products', {
    token: t.owner.accessToken,
    body: {
      id,
      name,
      category: 'Drinks',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        {
          id: unitId,
          name: 'bottle',
          factor: 1,
          isBase: true,
          isDefaultSale: true,
          allowFraction: false,
        },
      ],
    },
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, unitId };
}

describe('what is stored', () => {
  it('a small summary in the audit log, the items apart, once per record id', async () => {
    const { t, attendant } = await shop();
    const body = record(t, attendant, { counts: { sale: 3, 'product.create': 1 } });
    expect(statuses(await Promise.all([1, 2, 3].map(() => post(attendant, body))))).toEqual([
      204, 204, 204,
    ]);
    expect(await details(t.businessId)).toBe(1);
    const [row] = await sql<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log
        WHERE business_id = $1 AND action = 'device.changes_discarded'`,
      [t.businessId],
    );
    expect(Object.keys(row?.metadata ?? {}).sort()).toEqual([
      'count:product.create',
      'count:sale',
      'deviceId',
      'itemCount',
      'recordId',
      'total',
    ]);
    const changed = await post(attendant, { ...body, counts: { sale: 9 } });
    expect(changed.statusCode).toBe(409);
    expect(changed.json<{ code: string }>().code).toBe('idempotency_conflict');
  });

  it('takes the phone from the session and ignores names, role, time and device in the body', async () => {
    const { t, attendant } = await shop();
    const fake = randomUUID();
    const body = record(t, attendant, {
      deviceId: fake,
      at: '2000-01-01T00:00:00.000Z',
      byUserName: 'Someone Private',
      ofUserName: 'Someone Private',
      byRole: 'owner',
      extra: 'Someone Private',
    });
    expect((await post(attendant, body)).statusCode).toBe(204);
    const stored = await sql<{ device_id: string; received_at: Date; all: string }>(
      `SELECT device_id, received_at, to_jsonb(r)::text AS all
         FROM device_discard_record r WHERE business_id = $1`,
      [t.businessId],
    );
    expect(stored[0]?.device_id).toBe(attendant.deviceId);
    expect(stored[0]?.received_at.getFullYear()).not.toBe(2000);
    expect(stored[0]?.all).not.toContain('Someone Private');
    expect(stored[0]?.all).not.toContain(fake);
  });

  it('keeps no name for a product the server knows, by id or by name', async () => {
    const { t, attendant, manager } = await shop();
    const known = await addProduct(t, 'Palm Wine');
    const unknownId = randomUUID();
    const body = record(t, attendant, {
      counts: { sale: 4, 'supplier.upsert': 1 },
      items: [
        saleItem({ productId: known.id, productName: 'Palm Wine' }),
        saleItem({ productName: 'PALM WINE' }),
        saleItem({ productId: unknownId, productName: 'Never Sent Drink' }),
        saleItem({ productName: 'Also Never Sent', unitName: 'keg' }),
        { kind: 'supplier.upsert', id: randomUUID(), productName: 'A Supplier Name' },
      ],
    });
    expect((await post(attendant, body)).statusCode).toBe(204);
    const [row] = await sql<{ items: Record<string, unknown>[] }>(
      'SELECT items FROM device_discard_record WHERE business_id = $1',
      [t.businessId],
    );
    const [byId, byName, unsent, unsentNoId, supplier] = row?.items ?? [];
    expect(byId).toMatchObject({ productId: known.id, unitId: known.unitId });
    expect(byId).not.toHaveProperty('productName');
    expect(byId).not.toHaveProperty('unitName');
    expect(byName).toMatchObject({ productId: known.id, matchedByName: true });
    expect(byName).not.toHaveProperty('productName');
    expect(unsent).toMatchObject({ productId: unknownId, productName: 'Never Sent Drink' });
    expect(unsentNoId).toMatchObject({ productName: 'Also Never Sent', unitName: 'keg' });
    expect(supplier).not.toHaveProperty('productName');
    const shown = (await read(manager, body.id)).json<Detail>();
    expect(shown.items[0]).toMatchObject({ currentName: 'Palm Wine' });
  });

  it("another business's product id is treated as unknown and never named", async () => {
    const a = await shop();
    const b = await shop();
    const theirs = await addProduct(a.t, 'Secret Recipe Mix');
    const body = record(b.t, b.attendant, { items: [saleItem({ productId: theirs.id })] });
    expect((await post(b.attendant, body)).statusCode).toBe(204);
    const res = await read(b.t.owner, body.id);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('Secret Recipe Mix');
  });
});

describe('size and content limits', () => {
  it('accepts 500 items and refuses more; a long name is stored cut to 80 characters', async () => {
    const { t, attendant } = await shop();
    const items = (n: number) => Array.from({ length: n }, () => saleItem());
    expect((await post(attendant, record(t, attendant, { items: items(500) }))).statusCode).toBe(
      204,
    );
    expect((await post(attendant, record(t, attendant, { items: items(501) }))).statusCode).toBe(
      400,
    );
    const named = (productName: string) =>
      post(attendant, record(t, attendant, { items: [saleItem({ productName })] }));
    expect((await named('n'.repeat(80))).statusCode).toBe(204);
    // several names joined into one, as the app sends for a bulk add (D-087)
    const joined = Array.from({ length: 40 }, (_, i) => `Unsent product ${i} \u{1F35A}`).join(', ');
    const body = record(t, attendant, { items: [saleItem({ productName: joined })] });
    expect((await post(attendant, body)).statusCode).toBe(204);
    expect((await post(attendant, body)).statusCode).toBe(204); // the retry is still the same record
    const [row] = await sql<{ items: { productName: string }[] }>(
      'SELECT items FROM device_discard_record WHERE record_id = $1',
      [body.id],
    );
    const stored = row?.items[0]?.productName ?? '';
    expect(Array.from(stored).length).toBeLessThanOrEqual(80);
    expect(joined.startsWith(stored)).toBe(true);
    expect((await named('n'.repeat(10_001))).statusCode).toBe(400);
    expect(await details(t.businessId)).toBe(3);
  });

  it.each([
    ['a blank name', { items: [saleItem({ productName: '   ' })] }],
    ['control characters', { items: [saleItem({ productName: 'a\u0000b' })] }],
    ['half a surrogate pair', { items: [saleItem({ productName: 'a\ud800' })] }],
    ['an item id that is not a UUID', { items: [saleItem({ id: 'free text' })] }],
    ['a product id that is not a UUID', { items: [saleItem({ productId: 'x' })] }],
    ['an unknown item type', { items: [saleItem({ kind: 'note' })] }],
    ['an unknown count type', { counts: { 'anything.else': 1 } }],
    ['no counts', { counts: {} }],
    ['a time that is not one', { items: [saleItem({ occurredAt: 'yesterday' })] }],
    ['a huge quantity', { items: [saleItem({ qty: 1e13 })] }],
    ['a long unit name', { items: [saleItem({ unitName: 'u'.repeat(51) })] }],
  ])('refuses %s', async (_label, change) => {
    const { t, attendant } = await shop();
    expect((await post(attendant, record(t, attendant, change))).statusCode).toBe(400);
    expect(await details(t.businessId)).toBe(0);
    expect(await summaries(t.businessId)).toBe(0);
  });

  it('refuses a body over 128 KiB before reading it', async () => {
    const { t, attendant } = await shop();
    const res = await post(attendant, record(t, attendant, { padding: 'x'.repeat(130 * 1024) }));
    expect(res.statusCode).toBe(413);
    expect(res.json<{ code: string }>().code).toBe('payload_too_large');
  });
});

describe('daily limits', () => {
  it('per phone and per person, over 24 hours, not counting retries', async () => {
    const limited = await startApi({
      env: { DEVICE_RECORDS_PER_USER_DAILY: '3', DEVICE_RECORDS_PER_DEVICE_DAILY: '2' },
    });
    try {
      const t = await limited.register();
      const first = await limited.addStaff(t.owner.accessToken, 'attendant');
      const send = (who: Session, body = record(t, who)) => post(who, body, limited);
      const signIn = async () => (await limited.login(first.email)).json<Session>();

      // one phone: parallel requests cannot slip past its limit
      expect(statuses(await Promise.all([send(first), send(first), send(first)]))).toEqual([
        204, 204, 429,
      ]);
      // another phone of the same person: one more fits under the person's limit, then none
      const second = await signIn();
      expect(second.deviceId).not.toBe(first.deviceId);
      const kept = record(t, second);
      expect((await send(second, kept)).statusCode).toBe(204);
      expect((await send(second, kept)).statusCode).toBe(204); // a retry is not counted
      const refused = await send(second);
      expect(refused.statusCode).toBe(429);
      expect(refused.json<{ code: string }>().code).toBe('rate_limited');
      // another person is not affected
      const colleague = await limited.addStaff(t.owner.accessToken, 'attendant');
      expect((await send(colleague)).statusCode).toBe(204);

      limited.clock.advanceHours(25);
      expect((await send(await signIn())).statusCode).toBe(204);
    } finally {
      await limited.close();
    }
  });
});

describe('who may write and who may look', () => {
  it('refuses writing as someone else, for another business, or without signing in', async () => {
    const { t, attendant, manager } = await shop();
    const other = await shop();
    const mine = record(t, attendant);
    expect((await post(undefined, mine)).statusCode).toBe(401);
    expect((await post(other.t.owner, mine)).statusCode).toBe(403);
    expect((await post(manager, mine)).statusCode).toBe(403);
    const theirs = record(t, attendant, { ofUserId: manager.user.id });
    expect((await post(attendant, theirs)).statusCode).toBe(403);
    const foreign = record(t, manager, { ofUserId: other.t.owner.user.id });
    expect((await post(manager, foreign)).statusCode).toBe(400);
    expect(await details(t.businessId)).toBe(0);
    const allowed = record(t, manager, { ofUserId: attendant.user.id });
    expect((await post(manager, allowed)).statusCode).toBe(204);
  });

  it('shows items to the owner and managers only, auditing each look and each refusal', async () => {
    const { t, attendant, manager } = await shop();
    const other = await shop();
    const body = record(t, attendant);
    await post(attendant, body);
    expect((await read(attendant, body.id)).statusCode).toBe(403);
    expect((await read(other.t.owner, body.id)).statusCode).toBe(404);
    expect((await api.call('GET', `/audit/device-records/${body.id}`)).statusCode).toBe(401);
    expect((await read(t.owner, body.id)).statusCode).toBe(200);
    expect((await read(manager, body.id)).statusCode).toBe(200);
    expect((await read(manager, randomUUID())).statusCode).toBe(404);
    const looks = await sql<{ action: string; actor_user_id: string }>(
      `SELECT action, actor_user_id FROM audit_log
        WHERE business_id = $1 AND action LIKE 'device.discard%' ORDER BY action`,
      [t.businessId],
    );
    expect(looks.map((l) => l.action)).toEqual([
      'device.discard_details_denied',
      'device.discard_details_viewed',
      'device.discard_details_viewed',
    ]);
    expect(looks[0]?.actor_user_id).toBe(attendant.user.id);
    const page = await api.call('GET', '/audit?category=other', { token: t.owner.accessToken });
    expect(page.body).not.toContain('"items"');
  });

  it('row-level security hides the rows from another business at the database', async () => {
    const { t, attendant } = await shop();
    const other = await shop();
    await post(attendant, record(t, attendant));
    const c = await api.db.appClient();
    try {
      const count = async (businessId: string | undefined) => {
        await c.query('BEGIN');
        if (businessId !== undefined) {
          await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
        }
        const n = (await c.query('SELECT 1 FROM device_discard_record')).rowCount;
        await c.query('ROLLBACK');
        return n;
      };
      expect(await count(t.businessId)).toBe(1);
      expect(await count(other.t.businessId)).toBe(0);
      expect(await count(undefined)).toBe(0);
    } finally {
      await c.end();
    }
  });
});

describe('90-day retention', () => {
  /** A record as it would be `days` after it was received. */
  async function aged(businessId: string, userId: string, deviceId: string, days: number) {
    const recordId = randomUUID();
    await sql(
      `INSERT INTO device_discard_record (business_id, record_id, actor_user_id, affected_user_id,
         device_id, received_at, expires_at, counts, items)
       VALUES ($1, $2, $3, $3, $4, now() - $5 * interval '1 day',
         now() - $5 * interval '1 day' + interval '90 days', '{"sale":1}', '[]')`,
      [businessId, recordId, userId, deviceId, days],
    );
    return recordId;
  }

  it('sets the expiry 90 days ahead and refuses change or early deletion', async () => {
    const { t, attendant } = await shop();
    await post(attendant, record(t, attendant));
    const [row] = await sql<{ days: string }>(
      `SELECT extract(epoch FROM expires_at - received_at) / 86400 AS days
         FROM device_discard_record WHERE business_id = $1`,
      [t.businessId],
    );
    expect(Number(row?.days)).toBe(90);
    for (const statement of [
      `UPDATE device_discard_record SET items = '[]'`,
      'DELETE FROM device_discard_record',
      'TRUNCATE device_discard_record',
    ]) {
      await expect(sql(statement), statement).rejects.toThrow(/kept unchanged|permission/);
    }
    expect(await details(t.businessId)).toBe(1);
  });

  it('the cleanup removes only expired details and never the audit summary', async () => {
    const { t, attendant } = await shop();
    const fresh = record(t, attendant);
    await post(attendant, fresh);
    const expired = await aged(t.businessId, attendant.user.id, attendant.deviceId, 91);
    const nearly = await aged(t.businessId, attendant.user.id, attendant.deviceId, 89);
    const other = await shop();
    await aged(other.t.businessId, other.attendant.user.id, other.attendant.deviceId, 200);
    // already unreadable before any cleanup
    expect((await read(t.owner, expired)).statusCode).toBe(404);
    const before = await summaries(t.businessId);

    const cleanup = api.app.get(DeviceRecordRetention);
    const [first, second] = await Promise.all([cleanup.runOnce(), cleanup.runOnce()]);
    expect(first.deleted + second.deleted).toBe(2);
    expect(first.failed + second.failed).toBe(0);
    const left = await sql<{ record_id: string }>(
      'SELECT record_id FROM device_discard_record WHERE business_id = $1',
      [t.businessId],
    );
    expect(left.map((r) => r.record_id).sort()).toEqual([fresh.id, nearly].sort());
    expect(await details(other.t.businessId)).toBe(0);
    expect(await summaries(t.businessId)).toBe(before);
  });

  it('is unaffected by an application clock that runs ahead of the database', async () => {
    const { t, attendant } = await shop();
    const expired = await aged(t.businessId, attendant.user.id, attendant.deviceId, 95);
    const nearly = await aged(t.businessId, attendant.user.id, attendant.deviceId, 89);
    api.clock.advanceDays(30);
    try {
      const result = await api.app.get(DeviceRecordRetention).runOnce();
      expect(result.failed).toBe(0);
      const left = await sql<{ record_id: string }>(
        'SELECT record_id FROM device_discard_record WHERE business_id = $1',
        [t.businessId],
      );
      expect(left.map((r) => r.record_id)).toEqual([nearly]);
      expect(left.map((r) => r.record_id)).not.toContain(expired);
    } finally {
      api.clock.advanceDays(-30);
    }
  });

  it('logs a business that fails and still cleans the others', async () => {
    const stuck = await shop();
    const fine = await shop();
    for (const s of [stuck, fine])
      await aged(s.t.businessId, s.attendant.user.id, s.attendant.deviceId, 100);
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const blocker = await api.db.ownerClient();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM device_discard_record WHERE business_id = $1 FOR UPDATE', [
        stuck.t.businessId,
      ]);
      const result = await api.app.get(DeviceRecordRetention).runOnce();
      expect(result.failed).toBe(1);
      expect(await details(fine.t.businessId)).toBe(0);
      expect(await details(stuck.t.businessId)).toBe(1);
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'device_retention_business_failed',
          businessId: stuck.t.businessId,
          code: '55P03',
        }),
      );
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
      logged.mockRestore();
    }
    // the next pass picks it up
    expect((await api.app.get(DeviceRecordRetention).runOnce()).failed).toBe(0);
    expect(await details(stuck.t.businessId)).toBe(0);
  }, 30_000);
});

describe('rolling back the larger item limit (migration 0020)', () => {
  it('keeps records already stored with more than 200 items', async () => {
    const { t, attendant } = await shop();
    const items = Array.from({ length: 300 }, () => saleItem());
    expect((await post(attendant, record(t, attendant, { items }))).statusCode).toBe(204);
    const client = await api.db.ownerClient();
    const dir = resolveMigrationsDir(undefined);
    try {
      expect(await migrateDown(client, dir, 1)).toEqual(['0020_discard_items']);
      expect(await details(t.businessId)).toBe(1);
      // and new ones are held to the old limit again
      expect((await post(attendant, record(t, attendant, { items }))).statusCode).toBe(422);
      await migrateUp(client, dir);
    } finally {
      await client.end();
    }
    expect((await post(attendant, record(t, attendant, { items }))).statusCode).toBe(204);
  });
});
