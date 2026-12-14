/**
 * Prompt 9 step 2A (Finding C): an attendant may undo their own sale for 10 minutes, and that
 * window is measured on the SERVER's clock. A device clock cannot extend it.
 *
 * Rules under test (InventoryService.checkAttendantVoid):
 *  - own sale only;
 *  - the device's own times can only tighten the rule (void >= 10 min after the sale: refused);
 *  - a void that reaches the server within 10 min of the sale reaching it: accepted;
 *  - later than that: only an offline-queued void (its device time is > 1 min older than its
 *    arrival) from the SAME device within 24 h of the sale, accepted and flagged for review.
 *
 * This file has its own API and clock so moving the clock cannot disturb other suites.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, STRONG_PASSWORD, type Api, type Session } from '../support/api.js';

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface Push {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string; code: string; message: string }[];
}
interface Flag {
  id: string;
  kind: string;
  eventId?: string;
  status: 'open' | 'resolved';
}

const minute = 60_000;
const at = (offsetMs: number) => new Date(api.clock.now().getTime() + offsetMs).toISOString();

const send = (token: string, events: unknown[]) =>
  api.call('POST', '/sync/events', { token, body: { events } });
async function push(token: string, events: unknown[]): Promise<Push> {
  const res = await send(token, events);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Push>();
}
async function onHand(token: string, productId: string): Promise<number | undefined> {
  const res = await api.call('GET', '/stock', { token });
  return res
    .json<{ productId: string; qtyOnHandBase: number }[]>()
    .find((l) => l.productId === productId)?.qtyOnHandBase;
}
async function openFlags(token: string): Promise<Flag[]> {
  const res = await api.call('GET', '/sync/conflicts?status=open', { token });
  return res.json<Flag[]>();
}
interface AuditRow {
  action: string;
  outcome: string;
  actor_user_id: string | null;
  metadata: Record<string, unknown>;
}
async function auditRows(businessId: string, action: string): Promise<AuditRow[]> {
  const c = await api.db.ownerClient();
  try {
    return (
      await c.query<AuditRow>(
        `SELECT action, outcome, actor_user_id, metadata FROM audit_log
          WHERE business_id = $1 AND action = $2 ORDER BY created_at, id`,
        [businessId, action],
      )
    ).rows;
  } finally {
    await c.end();
  }
}

interface Shop {
  businessId: string;
  owner: Session;
  manager: Session;
  attendant: Session;
  ownerEmail: string;
  managerEmail: string;
  productId: string;
  unitId: string;
  /** signs the attendant in again on the SAME device (a fresh token; the clock may have moved) */
  attendantOnSameDevice(): Promise<string>;
  /** signs the attendant in on a DIFFERENT device */
  attendantOnOtherDevice(): Promise<{ token: string; deviceId: string }>;
}

async function shop(): Promise<Shop> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  const productId = randomUUID();
  const unitId = randomUUID();
  const created = await api.call('POST', '/products', {
    token: t.owner.accessToken,
    body: {
      id: productId,
      name: 'Garri',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        {
          id: unitId,
          name: 'kg',
          factor: 1,
          isBase: true,
          isDefaultSale: true,
          allowFraction: true,
        },
      ],
    },
  });
  expect(created.statusCode, created.body).toBe(204);
  const received = await push(t.owner.accessToken, [
    {
      id: randomUUID(),
      type: 'stock_in',
      productId,
      occurredAt: at(-5 * 60 * minute),
      payload: {
        batchId: randomUUID(),
        unitId,
        qty: 100,
        qtyBase: 100,
        totalCostMinor: 10_000,
      },
    },
  ]);
  expect(received.rejected).toEqual([]);
  const login = async (deviceId?: string) => {
    const res = await api.call('POST', '/auth/login', {
      body: {
        identifier: attendant.email,
        password: STRONG_PASSWORD,
        ...(deviceId === undefined ? {} : { deviceId }),
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ accessToken: string; deviceId?: string }>();
  };
  return {
    businessId: t.businessId,
    owner: t.owner,
    manager,
    attendant,
    ownerEmail: t.email,
    managerEmail: manager.email,
    productId,
    unitId,
    attendantOnSameDevice: async () => (await login(attendant.deviceId)).accessToken,
    attendantOnOtherDevice: async () => {
      const l = await login();
      return { token: l.accessToken, deviceId: l.deviceId ?? '' };
    },
  };
}

const saleEv = (s: Shop, occurredAt: string) => ({
  id: randomUUID(),
  type: 'sale',
  productId: s.productId,
  occurredAt,
  payload: { unitId: s.unitId, qty: 2, qtyBase: 2, unitPriceMinor: 500, totalMinor: 1000 },
});
const voidEv = (s: Shop, saleId: string, occurredAt: string, id: string = randomUUID()) => ({
  id,
  type: 'sale_void',
  productId: s.productId,
  occurredAt,
  payload: { saleEventId: saleId },
});

describe('attendant void window, measured on the server clock', () => {
  it('accepts an online void inside the window', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    api.clock.advance(3 * minute);
    const v = voidEv(s, sold.id, at(0));
    expect((await push(await s.attendantOnSameDevice(), [v])).accepted).toEqual([v.id]);
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(100);
  });

  it('refuses an online void after the window, and audits the refusal', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    api.clock.advance(11 * minute);
    const v = voidEv(s, sold.id, at(0)); // honest, current device time
    const res = await push(await s.attendantOnSameDevice(), [v]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected.map((r) => [r.id, r.code])).toEqual([[v.id, 'forbidden']]);
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(98);
    const rows = await auditRows(s.businessId, 'sync.void_denied');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'denied',
      actor_user_id: s.attendant.user.id,
      metadata: {
        eventId: v.id,
        saleEventId: sold.id,
        deviceId: s.attendant.deviceId,
        reason: 'server_window',
      },
    });
  });

  it('is not fooled by a device clock set back to just after the sale', async () => {
    const s = await shop();
    const saleTime = at(-1000);
    const sold = saleEv(s, saleTime);
    await push(s.attendant.accessToken, [sold]);
    api.clock.advance(2 * 60 * minute); // two hours later on the server's clock
    // a second phone sets its clock back so the void looks like it came 2 minutes after the sale
    const other = await s.attendantOnOtherDevice();
    const v = voidEv(s, sold.id, new Date(Date.parse(saleTime) + 2 * minute).toISOString());
    const res = await push(other.token, [v]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.code).toBe('forbidden');
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(98);
    // and a phone that claims the current time is judged on arrival, not on what it claims
    const online = voidEv(s, sold.id, at(0));
    const res2 = await push(await s.attendantOnSameDevice(), [online]);
    expect(res2.accepted).toEqual([]);
    expect(res2.rejected[0]?.code).toBe('forbidden');
  });

  it('refuses a void whose device time is 10 minutes or more after the sale', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    const v = voidEv(s, sold.id, new Date(Date.parse(sold.occurredAt) + 10 * minute).toISOString());
    const res = await push(s.attendant.accessToken, [v]);
    expect(res.rejected[0]?.code).toBe('forbidden');
    const rows = await auditRows(s.businessId, 'sync.void_denied');
    expect(rows.at(-1)?.metadata.reason).toBe('device_window');
  });

  it('accepts a queued offline void from the same device and flags it for review', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    const voidedAtDevice = at(2 * minute); // the phone was offline and voided 2 min after selling
    api.clock.advance(5 * 60 * minute); // it reaches the server five hours later
    const v = voidEv(s, sold.id, voidedAtDevice);
    const res = await push(await s.attendantOnSameDevice(), [v]);
    expect(res.accepted).toEqual([v.id]);
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(100);
    const flagged = (await openFlags(s.owner.accessToken)).filter((f) => f.eventId === v.id);
    expect(flagged.map((f) => f.kind)).toEqual(['clock_suspect']);
  });

  it('refuses a queued offline void older than 24 hours on the server clock', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    const voidedAtDevice = at(2 * minute);
    api.clock.advanceHours(25);
    const v = voidEv(s, sold.id, voidedAtDevice);
    const res = await push(await s.attendantOnSameDevice(), [v]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.code).toBe('forbidden');
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(98);
    const rows = await auditRows(s.businessId, 'sync.void_denied');
    expect(rows.at(-1)?.metadata.reason).toBe('offline_cap');
  });

  it('refuses a queued offline void from a different device than the sale', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    const voidedAtDevice = at(2 * minute);
    api.clock.advance(3 * 60 * minute);
    const other = await s.attendantOnOtherDevice();
    expect(other.deviceId).not.toBe(s.attendant.deviceId);
    const v = voidEv(s, sold.id, voidedAtDevice);
    const res = await push(other.token, [v]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]?.code).toBe('forbidden');
    const rows = await auditRows(s.businessId, 'sync.void_denied');
    expect(rows.at(-1)?.metadata).toMatchObject({
      reason: 'other_device',
      deviceId: other.deviceId,
    });
  });

  it("refuses an attendant's void of someone else's sale and audits it", async () => {
    const s = await shop();
    const ownerSale = saleEv(s, at(-1000));
    await push(s.owner.accessToken, [ownerSale]);
    const v = voidEv(s, ownerSale.id, at(0));
    const res = await push(s.attendant.accessToken, [v]);
    expect(res.rejected[0]?.code).toBe('forbidden');
    const rows = await auditRows(s.businessId, 'sync.void_denied');
    expect(rows.at(-1)?.metadata.reason).toBe('not_own_sale');
  });

  it('cannot be bypassed by retrying a refused void with different timestamps or the same id', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    api.clock.advance(30 * minute);
    const id = randomUUID();
    const token = await s.attendantOnSameDevice();
    const first = await push(token, [voidEv(s, sold.id, at(0), id)]);
    expect(first.rejected[0]?.code).toBe('forbidden');
    // same id, device time moved back to right after the sale and now claiming to be queued
    // offline: the earlier refusal is remembered, so it is still refused
    const retry = await push(token, [voidEv(s, sold.id, at(-30 * minute), id)]);
    expect(retry.accepted).toEqual([]);
    expect(retry.rejected[0]?.code).toBe('forbidden');
    // a brand-new id with the same backdated time: also refused
    const fresh = await push(token, [voidEv(s, sold.id, at(-30 * minute))]);
    expect(fresh.accepted).toEqual([]);
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(98);
    const reasons = (await auditRows(s.businessId, 'sync.void_denied')).map(
      (r) => r.metadata.reason,
    );
    expect(reasons).toEqual(['server_window', 'retry_after_denial', 'retry_after_denial']);
  });

  it('is idempotent: replaying an accepted void stores nothing new and is not audited as a denial', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    await push(s.attendant.accessToken, [sold]);
    const v = voidEv(s, sold.id, at(0));
    expect((await push(s.attendant.accessToken, [v])).accepted).toEqual([v.id]);
    api.clock.advance(20 * minute); // long past the window now
    const again = await push(await s.attendantOnSameDevice(), [v]);
    expect(again.duplicates).toEqual([v.id]);
    expect(again.rejected).toEqual([]);
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(100);
    expect(await auditRows(s.businessId, 'sync.void_denied')).toEqual([]);
  });

  it('accepts a sale and its void in the same batch (server time is the same for both)', async () => {
    const s = await shop();
    const sold = saleEv(s, at(-1000));
    const v = voidEv(s, sold.id, at(-500));
    const res = await push(s.attendant.accessToken, [sold, v]);
    expect(res.accepted.sort()).toEqual([sold.id, v.id].sort());
    expect(await onHand(s.owner.accessToken, s.productId)).toBe(100);
  });

  it('leaves the Owner and the Manager unrestricted by the window', async () => {
    const s = await shop();
    const first = saleEv(s, at(-1000));
    const second = saleEv(s, at(-900));
    await push(s.attendant.accessToken, [first, second]);
    api.clock.advanceHours(30); // far beyond both the 10-minute window and the 24 h offline cap
    const ownerToken = (await api.login(s.ownerEmail)).json<{ accessToken: string }>().accessToken;
    const v1 = voidEv(s, first.id, at(0));
    expect((await push(ownerToken, [v1])).accepted).toEqual([v1.id]);
    const managerToken = (await api.login(s.managerEmail)).json<{ accessToken: string }>()
      .accessToken;
    const v2 = voidEv(s, second.id, at(0));
    expect((await push(managerToken, [v2])).accepted).toEqual([v2.id]);
    expect(await onHand(ownerToken, s.productId)).toBe(100);
    expect(await auditRows(s.businessId, 'sync.void_denied')).toEqual([]);
  });
});
