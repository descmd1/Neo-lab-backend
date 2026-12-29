import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/bootstrap.js';
import { AlertsJob } from '../../src/modules/alerts/alerts.job.js';
import { addDays } from '../../src/modules/inventory/domain/dates.js';
import { createRootLogger, NestPinoLogger } from '../../src/platform/logging/logger.js';
import { FakeClock, startApi, type Api } from '../support/api.js';
import { FakePush } from '../support/fake-push.js';

/**
 * Prompt 7: the alerts engine, in-app alert API, push subscriptions, scheduled job, one push per
 * product per day, retries and failure recording. Real PostgreSQL, fixed clock, scripted provider
 * (no real push service is contacted).
 *
 * The clock starts at 23:30 UTC on 2030-01-01, which is 00:30 on 2030-01-02 in Africa/Lagos (the
 * business timezone), so the local day and the UTC day differ throughout these tests.
 */

const START = new Date('2030-01-01T23:30:00.000Z');
const LAGOS_TODAY = '2030-01-02';
const clock = new FakeClock(START);
const fake = new FakePush();
const logLines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _enc, cb) {
    logLines.push(chunk.toString());
    cb();
  },
});

let api: Api;
let job: AlertsJob;
beforeAll(async () => {
  api = await startApi({
    clock,
    build: (config, c) =>
      createApp(config, { clock: c, push: fake, logger: createRootLogger('info', sink) }),
  });
  job = api.app.get(AlertsJob, { strict: false });
});
afterAll(async () => {
  await api.close();
});
// A worker pass visits every business in this directory. Without this, each test also processed all
// the businesses left by the tests before it, grew slower as the file went on and, on a loaded
// machine, ran past its time limit (its loop then moved the shared clock under the next test).
beforeEach(async () => {
  await ownerQuery('DELETE FROM business_directory');
});

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const req = (method: Method, url: string, token?: string, body?: unknown) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

interface Shop {
  owner: string;
  manager: string;
  attendant: string;
  businessId: string;
  ownerId: string;
  attendantId: string;
}
async function shop(): Promise<Shop> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return {
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    businessId: t.businessId,
    ownerId: t.owner.user.id,
    attendantId: attendant.user.id,
  };
}

interface Prod {
  id: string;
  kg: string;
}
async function product(token: string, name: string, reorderLevelBase: number): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name,
    category: '',
    reorderLevelBase,
    isFavourite: false,
    units: [
      { id: kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
    ],
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, kg };
}

const at = (minutes: number): string => new Date(START.getTime() + minutes * 60_000).toISOString();
const stockIn = (p: Prod, qty: number, when: number, expiryDate?: string) => ({
  id: randomUUID(),
  type: 'stock_in',
  productId: p.id,
  occurredAt: at(when),
  payload: {
    batchId: randomUUID(),
    unitId: p.kg,
    qty,
    qtyBase: qty,
    totalCostMinor: Math.round(qty * 123_456),
    ...(expiryDate === undefined ? {} : { expiryDate }),
  },
});
const sale = (p: Prod, qty: number, when: number) => ({
  id: randomUUID(),
  type: 'sale',
  productId: p.id,
  occurredAt: at(when),
  payload: {
    unitId: p.kg,
    qty,
    qtyBase: qty,
    unitPriceMinor: 500,
    totalMinor: Math.round(qty * 500),
  },
});
const spoilage = (p: Prod, qty: number, when: number) => ({
  id: randomUUID(),
  type: 'spoilage',
  productId: p.id,
  occurredAt: at(when),
  payload: { unitId: p.kg, qty, qtyBase: qty, reason: 'damaged' },
});
async function push(token: string, events: unknown[]): Promise<void> {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ rejected: unknown[] }>().rejected).toEqual([]);
}

interface AlertRow {
  id: string;
  kind: 'low_stock' | 'near_expiry';
  productId: string;
  batchId?: string;
  message: string;
  createdAt: string;
  status: 'open' | 'read' | 'dismissed';
}
/** What GET /alerts returns right now: stored alerts only, nothing is generated by the read. */
async function readAlerts(token: string, query = ''): Promise<AlertRow[]> {
  const res = await req('GET', `/alerts${query}`, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<AlertRow[]>();
}
/** One worker pass (generates, resolves, plans pushes), then the read. */
async function alerts(token: string, query = ''): Promise<AlertRow[]> {
  await job.runOnce();
  return readAlerts(token, query);
}
const forProduct = (list: AlertRow[], p: Prod) => list.filter((a) => a.productId === p.id);

// synthetic, generated per run: never a real key
const AUTH_SECRET = randomBytes(16).toString('base64url');
let counter = 0;
const subBody = (label = 'a') => {
  counter += 1;
  return {
    endpoint: `https://push.example.com/${label}-${counter}-${randomUUID()}`,
    keys: { p256dh: randomBytes(65).toString('base64url'), auth: AUTH_SECRET },
  };
};
async function subscribe(
  token: string,
  body = subBody(),
): Promise<{ id: string; endpoint: string }> {
  const res = await req('POST', '/push/subscriptions', token, body);
  expect(res.statusCode, res.body).toBe(201);
  return { id: res.json<{ id: string }>().id, endpoint: body.endpoint };
}
const revokedAt = async (id: string) =>
  (
    await ownerQuery<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM push_subscription WHERE id = $1`,
      [id],
    )
  )[0]?.revoked_at;

describe('low-stock alerts', () => {
  it('follow the replayed stock: strictly below the level only, resolved but kept', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Palm oil', 10);
    await push(s.owner, [stockIn(p, 11, -300)]);
    expect(forProduct(await alerts(s.owner), p)).toEqual([]); // 11 against 10

    await push(s.owner, [sale(p, 1, -250)]);
    expect(forProduct(await alerts(s.owner), p)).toEqual([]); // exactly 10: not below

    await push(s.owner, [sale(p, 1, -200)]); // 9
    const [low] = forProduct(await alerts(s.owner), p);
    expect(low).toMatchObject({
      kind: 'low_stock',
      status: 'open',
      message: 'Palm oil is low: 9 kg left',
    });
    expect(low?.batchId).toBeUndefined();
    expect(low?.id).toMatch(/^[0-9a-f-]{36}$/);

    await push(s.owner, [stockIn(p, 2, -100)]); // 11 on hand: above the level
    expect(forProduct(await alerts(s.owner), p)).toEqual([]);
    const rows = await ownerQuery<{ resolved_at: Date | null }>(
      `SELECT resolved_at FROM alert WHERE id = $1`,
      [low?.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resolved_at).not.toBeNull();

    // it drops again: a NEW alert with a new id; the resolved one stays as history
    await push(s.owner, [sale(p, 3, -50)]);
    const [again] = forProduct(await alerts(s.owner), p);
    expect(again?.id).not.toBe(low?.id);
    expect(await ownerQuery(`SELECT 1 FROM alert WHERE product_id = $1`, [p.id])).toHaveLength(2);
  });

  it('respects six-decimal quantities at the threshold', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Saffron', 5);
    await push(s.owner, [stockIn(p, 10, -300), sale(p, 4.999999, -200)]); // 5.000001 left
    expect(forProduct(await alerts(s.owner), p)).toEqual([]);
    await push(s.owner, [sale(p, 0.000001, -150)]); // exactly 5: still not below
    expect(forProduct(await alerts(s.owner), p)).toEqual([]);
    await push(s.owner, [sale(p, 0.000001, -100)]); // 4.999999 left
    expect(forProduct(await alerts(s.owner), p)).toHaveLength(1);
  });

  it('ignores products without a reorder level and archived products', async () => {
    const s = await shop();
    const none = await product(s.owner, 'No level', 0);
    const gone = await product(s.owner, 'Archived', 5);
    await push(s.owner, [stockIn(gone, 1, -300)]);
    expect((await req('DELETE', `/products/${gone.id}`, s.owner)).statusCode).toBeLessThan(300);
    const list = await alerts(s.owner);
    expect(forProduct(list, none)).toEqual([]);
    expect(forProduct(list, gone)).toEqual([]);
  });
});

describe('near-expiry alerts', () => {
  it('uses the three-day window in the business timezone, not UTC', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Yoghurt', 0);
    const day = (n: number) => addDays(LAGOS_TODAY, n);
    // in UTC "today" is 2030-01-01, so +3 local days would be +4 UTC days
    await push(s.owner, [
      stockIn(p, 1, -300, day(3)), // exactly three days: alerted
      stockIn(p, 2, -299, day(4)), // just outside: not alerted
      stockIn(p, 3, -298, day(0)), // today
      stockIn(p, 4, -297, day(-1)), // already expired, still holds stock
      stockIn(p, 5, -296), // no expiry date
    ]);
    const list = forProduct(await alerts(s.owner), p);
    expect(list.map((a) => a.message).sort()).toEqual(
      [
        'Yoghurt: 1 kg expire in 3 d',
        'Yoghurt: 3 kg expires today',
        'Yoghurt: 4 kg expired',
      ].sort(),
    );
    expect(list.every((a) => a.kind === 'near_expiry' && a.batchId !== undefined)).toBe(true);
  });

  it('changes nothing: events, batches and expiry dates stay as they were', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Cream', 0);
    await push(s.owner, [stockIn(p, 6, -300, addDays(LAGOS_TODAY, -2))]);
    const count = () =>
      ownerQuery<{ n: string }>(
        `SELECT count(*)::text AS n FROM stock_event WHERE business_id = $1`,
        [s.businessId],
      );
    const before = await count();
    await alerts(s.owner);
    await job.runOnce();
    expect(await count()).toEqual(before);
    const batches = await req('GET', `/stock/${p.id}/batches`, s.owner);
    expect(batches.json<{ qtyRemainingBase: number; expiryDate: string }[]>()).toMatchObject([
      { qtyRemainingBase: 6, expiryDate: addDays(LAGOS_TODAY, -2) },
    ]);
  });

  it('agrees with the authoritative state after sales and spoilage', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Bread', 0);
    await push(s.owner, [stockIn(p, 4, -300, addDays(LAGOS_TODAY, 1))]);
    expect(forProduct(await alerts(s.owner), p)).toHaveLength(1);
    await push(s.owner, [sale(p, 1, -200)]);
    expect(forProduct(await alerts(s.owner), p)[0]?.message).toBe('Bread: 3 kg expire in 1 d');
    await push(s.owner, [spoilage(p, 3, -100)]); // the rest is written off
    expect(forProduct(await alerts(s.owner), p)).toEqual([]);
  });
});

describe('who sees what', () => {
  it('every role gets alerts and no cost, margin or value appears anywhere', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Cheese', 100);
    await push(s.owner, [stockIn(p, 2, -300, addDays(LAGOS_TODAY, 2))]);
    await job.runOnce();
    for (const token of [s.owner, s.manager, s.attendant]) {
      const res = await req('GET', '/alerts', token);
      expect(res.statusCode).toBe(200);
      expect(forProduct(res.json<AlertRow[]>(), p)).toHaveLength(2); // low stock + near expiry
      expect(res.body).not.toMatch(/cost|margin|value|price|123456/i);
    }
  });

  it('refuses unauthenticated calls to every new route', async () => {
    expect((await req('GET', '/alerts')).statusCode).toBe(401);
    const patch = await req('PATCH', `/alerts/${randomUUID()}`, undefined, { status: 'read' });
    expect(patch.statusCode).toBe(401);
    expect((await req('POST', '/push/subscriptions', undefined, subBody())).statusCode).toBe(401);
    expect((await req('DELETE', `/push/subscriptions/${randomUUID()}`)).statusCode).toBe(401);
  });

  it('keeps businesses apart: no foreign alerts, and a foreign alert id is a 404', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await product(a.owner, 'A-only item', 10);
    await push(a.owner, [stockIn(pa, 1, -300)]);
    const [alertA] = forProduct(await alerts(a.owner), pa);
    expect(alertA).toBeDefined();
    expect(forProduct(await alerts(b.owner), pa)).toEqual([]);
    const res = await req('PATCH', `/alerts/${alertA?.id}`, b.owner, { status: 'read' });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('A-only');
    expect(forProduct(await alerts(a.owner), pa)[0]?.status).toBe('open');
  });
});

describe('PATCH /alerts/:id', () => {
  it('marks read, repeats safely, dismisses, refuses dismissed-to-read, and audits real changes', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Rice', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const [a] = forProduct(await alerts(s.owner), p);
    const url = `/alerts/${a?.id}`;
    const patch = (status: string) => req('PATCH', url, s.owner, { status });

    const read = await patch('read');
    expect(read.statusCode).toBe(200);
    expect(read.json<AlertRow>()).toMatchObject({ id: a?.id, status: 'read' });
    expect((await patch('read')).json<AlertRow>().status).toBe('read');
    expect(forProduct(await alerts(s.owner), p)[0]?.status).toBe('read');

    expect((await patch('dismissed')).statusCode).toBe(200);
    expect((await patch('dismissed')).statusCode).toBe(200);
    expect((await patch('read')).statusCode).toBe(409);

    expect(forProduct(await alerts(s.owner), p)).toEqual([]);
    const all = await alerts(s.owner, '?includeDismissed=true');
    expect(forProduct(all, p)[0]?.status).toBe('dismissed');

    const audit = await ownerQuery<{ action: string; n: string }>(
      `SELECT action, count(*)::text AS n FROM audit_log
        WHERE business_id = $1 AND action LIKE 'alert.%' GROUP BY action ORDER BY action`,
      [s.businessId],
    );
    expect(audit).toEqual([
      { action: 'alert.dismissed', n: '1' },
      { action: 'alert.read', n: '1' },
    ]);
  });

  it('is per user: an attendant dismissing leaves it open for the manager', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Garri', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const [a] = forProduct(await alerts(s.attendant), p);
    const res = await req('PATCH', `/alerts/${a?.id}`, s.attendant, { status: 'dismissed' });
    expect(res.statusCode).toBe(200);
    expect(forProduct(await alerts(s.attendant), p)).toEqual([]);
    expect(forProduct(await alerts(s.manager), p)[0]?.status).toBe('open');
  });

  it('rejects bad input and unknown ids', async () => {
    const s = await shop();
    const patch = (id: string, body: unknown) => req('PATCH', `/alerts/${id}`, s.owner, body);
    expect((await patch('not-a-uuid', { status: 'read' })).statusCode).toBe(400);
    expect((await patch(randomUUID(), { status: 'read' })).statusCode).toBe(404);
    expect((await patch(randomUUID(), { status: 'open' })).statusCode).toBe(400);
    expect((await patch(randomUUID(), { status: 'read', x: 1 })).statusCode).toBe(400);
    expect((await req('GET', '/alerts?includeDismissed=maybe', s.owner)).statusCode).toBe(400);
  });

  it('stays consistent when the same alert is changed by many requests at once', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Beans', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const [a] = forProduct(await alerts(s.owner), p);
    const statuses = ['read', 'dismissed', 'read', 'dismissed', 'read', 'dismissed'];
    const results = await Promise.all(
      statuses.map((status) => req('PATCH', `/alerts/${a?.id}`, s.owner, { status })),
    );
    for (const r of results) expect([200, 409]).toContain(r.statusCode);
    const state = await ownerQuery<{ status: string }>(
      `SELECT status FROM alert_user_state WHERE alert_id = $1`,
      [a?.id],
    );
    expect(state).toHaveLength(1);
    // a dismissal can never be undone, so once any request dismissed it, it stays dismissed
    expect(state[0]?.status).toBe('dismissed');
  });

  it('GET /alerts only reads: it creates and changes nothing, the worker does', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Salt', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const snapshot = () =>
      ownerQuery<object>(
        `SELECT (SELECT count(*) FROM alert)::int AS alerts,
                (SELECT count(*) FROM alert_user_state)::int AS states,
                (SELECT count(*) FROM audit_log)::int AS audits,
                (SELECT coalesce(max(last_seen_at)::text, '') FROM alert) AS last_seen`,
      );
    const before = await snapshot();
    // the condition holds, but nothing has generated an alert yet
    expect(forProduct(await readAlerts(s.owner), p)).toEqual([]);
    expect(await snapshot()).toEqual(before);
    // the worker generates it; reading it changes nothing, however often or by whom
    await job.runOnce();
    const generated = await snapshot();
    for (const token of [s.owner, s.manager, s.attendant, s.owner]) {
      expect(forProduct(await readAlerts(token), p)).toHaveLength(1);
    }
    expect(await snapshot()).toEqual(generated);
    // and a read does not resolve a stale alert either: only the worker does
    await push(s.owner, [stockIn(p, 20, -100)]);
    expect(forProduct(await readAlerts(s.owner), p)).toHaveLength(1);
    await job.runOnce();
    expect(forProduct(await readAlerts(s.owner), p)).toEqual([]);
  });

  it('simultaneous worker passes create one alert, not several', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Pepper', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    await Promise.all(Array.from({ length: 8 }, () => job.runOnce()));
    expect(forProduct(await readAlerts(s.owner), p)).toHaveLength(1);
    expect(await ownerQuery(`SELECT 1 FROM alert WHERE product_id = $1`, [p.id])).toHaveLength(1);
  });
});

describe('push subscriptions', () => {
  it('registers, never echoes the endpoint or keys, and registering again is idempotent', async () => {
    const s = await shop();
    const body = subBody();
    const first = await req('POST', '/push/subscriptions', s.attendant, body);
    expect(first.statusCode).toBe(201);
    expect(first.body).not.toContain(body.endpoint);
    expect(first.body).not.toContain(body.keys.auth);
    expect(Object.keys(first.json<object>()).sort()).toEqual([
      'createdAt',
      'id',
      'lastRegisteredAt',
      'status',
    ]);
    const second = await req('POST', '/push/subscriptions', s.attendant, body);
    expect(second.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    const rows = await ownerQuery(`SELECT 1 FROM push_subscription WHERE endpoint = $1`, [
      body.endpoint,
    ]);
    expect(rows).toHaveLength(1);
  });

  it('validates the input', async () => {
    const s = await shop();
    const good = subBody();
    for (const bad of [
      {},
      { ...good, endpoint: 'http://push.example.com/x' },
      { ...good, endpoint: 'https://127.0.0.1/x' },
      { ...good, endpoint: 'https://localhost/x' },
      { ...good, keys: { ...good.keys, auth: 'bad key!' } },
      { ...good, keys: { p256dh: good.keys.p256dh } },
      { ...good, businessId: randomUUID() },
      { ...good, userId: randomUUID() },
    ]) {
      expect((await req('POST', '/push/subscriptions', s.owner, bad)).statusCode).toBe(400);
    }
  });

  it('is owned by the caller: only they revoke it, other users and businesses get 404', async () => {
    const a = await shop();
    const b = await shop();
    const sub = await subscribe(a.attendant);
    const del = (token: string, id = sub.id) =>
      req('DELETE', `/push/subscriptions/${id}`, token).then((r) => r.statusCode);
    expect(await del(a.manager)).toBe(404);
    expect(await del(b.owner)).toBe(404);
    expect(await revokedAt(sub.id)).toBeNull();
    expect(await del(a.attendant)).toBe(204);
    expect(await del(a.attendant)).toBe(204);
    expect(await del(a.attendant, randomUUID())).toBe(404);
    const row = await ownerQuery<{ revoked_reason: string }>(
      `SELECT revoked_reason FROM push_subscription WHERE id = $1`,
      [sub.id],
    );
    expect(row[0]?.revoked_reason).toBe('user');
    const audit = await ownerQuery(
      `SELECT 1 FROM audit_log WHERE business_id = $1 AND action = 'push.subscription_revoked'`,
      [a.businessId],
    );
    expect(audit).toHaveLength(1);
  });

  it('registering a revoked endpoint again re-activates it', async () => {
    const s = await shop();
    const body = subBody();
    const sub = await subscribe(s.owner, body);
    await req('DELETE', `/push/subscriptions/${sub.id}`, s.owner);
    expect(await revokedAt(sub.id)).not.toBeNull();
    const again = await req('POST', '/push/subscriptions', s.owner, body);
    expect(again.json<{ id: string }>().id).toBe(sub.id);
    expect(await revokedAt(sub.id)).toBeNull();
  });

  it('keeps the same endpoint in two businesses as two independent subscriptions', async () => {
    const a = await shop();
    const b = await shop();
    const body = subBody();
    const sa = await subscribe(a.owner, body);
    const sb = await subscribe(b.owner, body);
    expect(sa.id).not.toBe(sb.id);
    await req('DELETE', `/push/subscriptions/${sb.id}`, b.owner);
    expect(await revokedAt(sa.id)).toBeNull();
  });
});

describe('the scheduled job without a push provider', () => {
  it('stores alerts and plans no push', async () => {
    const plain = await startApi({ clock: new FakeClock(START) });
    try {
      const t = await plain.register();
      const tok = t.owner.accessToken;
      const kg = randomUUID();
      const made = await plain.call('POST', '/products', {
        token: tok,
        body: {
          id: randomUUID(),
          name: 'Tea',
          category: '',
          reorderLevelBase: 9,
          isFavourite: false,
          units: [
            {
              id: kg,
              name: 'kg',
              factor: 1,
              isBase: true,
              isDefaultSale: true,
              allowFraction: true,
            },
          ],
        },
      });
      expect(made.statusCode).toBe(204);
      const sub = await plain.call('POST', '/push/subscriptions', { token: tok, body: subBody() });
      expect(sub.statusCode).toBe(201);
      const summary = await plain.app.get(AlertsJob, { strict: false }).runOnce();
      expect(summary.alertsCreated).toBe(1);
      expect(summary.noticesMade).toBe(0);
      const c = await plain.db.ownerClient();
      try {
        expect((await c.query(`SELECT 1 FROM push_notice`)).rowCount).toBe(0);
        expect((await c.query(`SELECT 1 FROM push_delivery`)).rowCount).toBe(0);
      } finally {
        await c.end();
      }
    } finally {
      await plain.close();
    }
  });
});

describe('pushes: one per product per local day', () => {
  async function lowShop(label: string) {
    const s = await shop();
    const p = await product(s.owner, label, 10);
    await push(s.owner, [stockIn(p, 2, -300)]);
    const sub = await subscribe(s.owner, subBody(label));
    return { s, p, sub };
  }
  const calls = (endpoint: string) => fake.calls.filter((c) => c.endpoint === endpoint);

  it('sends once, then not again on repeated runs', async () => {
    const { sub, p } = await lowShop('once');
    const first = await job.runOnce();
    expect(first.delivery.sent).toBeGreaterThanOrEqual(1);
    expect(calls(sub.endpoint)).toHaveLength(1);
    expect(calls(sub.endpoint)[0]?.message.body).toBe('once is low: 2 kg left');
    await job.runOnce();
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(1);
    const rows = await ownerQuery<{ n: string }>(
      `SELECT count(*)::text AS n FROM push_notice WHERE product_id = $1`,
      [p.id],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('does not double-send when several workers run at once', async () => {
    const { sub } = await lowShop('race');
    await Promise.all(Array.from({ length: 6 }, () => job.runOnce()));
    expect(calls(sub.endpoint)).toHaveLength(1);
    const d = await ownerQuery<{ status: string; attempts: number }>(
      `SELECT d.status, d.attempts FROM push_delivery d
         JOIN push_subscription s ON s.id = d.subscription_id WHERE s.endpoint = $1`,
      [sub.endpoint],
    );
    expect(d).toEqual([{ status: 'sent', attempts: 1 }]);
  });

  it('counts several reasons for one product as one item and one push', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Milk', 10);
    await push(s.owner, [
      stockIn(p, 2, -300, addDays(LAGOS_TODAY, 1)),
      stockIn(p, 1, -299, addDays(LAGOS_TODAY, 2)),
    ]);
    const sub = await subscribe(s.owner, subBody('multi'));
    await job.runOnce();
    await job.runOnce();
    const sent = calls(sub.endpoint);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.title).toBe('Stock alerts');
    expect(sent[0]?.message.body).toContain('Milk is low');
    expect(sent[0]?.message.body).toContain('expire in 1 d');
    expect(sent[0]?.message.body).toContain('expire in 2 d');
    expect(sent[0]?.message.body).not.toMatch(/cost|margin|value|123456/i);
    const n = await ownerQuery<{ reasons: string[] }>(
      `SELECT reasons FROM push_notice WHERE product_id = $1`,
      [p.id],
    );
    expect(n).toHaveLength(1);
    expect(n[0]?.reasons).toHaveLength(3);
  });

  it('a new reason later the same day shows in the app but sends no second push', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Honey', 0);
    const sub = await subscribe(s.owner, subBody('later'));
    await push(s.owner, [stockIn(p, 1, -300, addDays(LAGOS_TODAY, 1))]);
    await job.runOnce();
    await push(s.owner, [stockIn(p, 1, -200, addDays(LAGOS_TODAY, 2))]);
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(1);
    expect(forProduct(await alerts(s.owner), p)).toHaveLength(2);
  });

  it('counts the day in the business timezone and sends again the next local day', async () => {
    const { sub } = await lowShop('days');
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(1);
    // 22:59 UTC on 2 Jan is 23:59 in Lagos: still 2 Jan, no new push
    clock.advance(new Date('2030-01-02T22:59:00.000Z').getTime() - clock.now().getTime());
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(1);
    // one minute later it is 3 Jan in Lagos
    clock.advance(60_000);
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(2);
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(2);
  });

  it('is not reset by a restart: a new process over the same database sends nothing again', async () => {
    const { sub } = await lowShop('restart');
    await job.runOnce();
    expect(calls(sub.endpoint)).toHaveLength(1);
    const fake2 = new FakePush();
    const second = await startApi({
      db: api.db,
      clock,
      build: (config, c) => createApp(config, { clock: c, push: fake2 }),
    });
    try {
      await second.app.get(AlertsJob, { strict: false }).runOnce();
      expect(fake2.calls.filter((c) => c.endpoint === sub.endpoint)).toEqual([]);
    } finally {
      await second.close();
    }
  });

  it('sends only to the right business, and skips revoked or deactivated users', async () => {
    const a = await lowShop('tenantA');
    const b = await lowShop('tenantB');
    const revoked = await subscribe(a.s.manager, subBody('revoked'));
    await req('DELETE', `/push/subscriptions/${revoked.id}`, a.s.manager);
    const gone = await subscribe(a.s.attendant, subBody('deactivated'));
    await ownerQuery(
      `UPDATE app_user SET status = 'deactivated', deactivated_at = now() WHERE id = $1`,
      [a.s.attendantId],
    );
    await job.runOnce();
    expect(calls(a.sub.endpoint)).toHaveLength(1);
    expect(calls(b.sub.endpoint)).toHaveLength(1);
    expect(calls(revoked.endpoint)).toEqual([]);
    expect(calls(gone.endpoint)).toEqual([]);
    expect(calls(b.sub.endpoint)[0]?.message.body).toContain('tenantB');
    expect(calls(b.sub.endpoint)[0]?.message.body).not.toContain('tenantA');
  });
});

describe('delivery failures', () => {
  async function one(label: string) {
    const s = await shop();
    const p = await product(s.owner, label, 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const sub = await subscribe(s.owner, subBody(label));
    return { s, sub };
  }
  interface DeliveryRow {
    status: string;
    attempts: number;
    last_error: string | null;
    next_attempt_at: Date;
    id: string;
  }
  const deliveryOf = async (endpoint: string) =>
    (
      await ownerQuery<DeliveryRow>(
        `SELECT d.id, d.status, d.attempts, d.last_error, d.next_attempt_at FROM push_delivery d
           JOIN push_subscription s ON s.id = d.subscription_id WHERE s.endpoint = $1`,
        [endpoint],
      )
    )[0];
  const attemptsOf = (deliveryId: string) =>
    ownerQuery<{ attempt_no: number; outcome: string; status_code: number | null }>(
      `SELECT attempt_no, outcome, status_code FROM push_delivery_attempt
        WHERE delivery_id = $1 ORDER BY attempt_no`,
      [deliveryId],
    );
  const callsTo = (endpoint: string) => fake.calls.filter((c) => c.endpoint === endpoint).length;

  it('retries a temporary failure after a delay, then succeeds', async () => {
    const { sub } = await one('retry');
    fake.answer(sub.endpoint, { kind: 'retry', errorClass: 'http_503', statusCode: 503 });
    await job.runOnce();
    const d1 = await deliveryOf(sub.endpoint);
    expect(d1).toMatchObject({ status: 'pending', attempts: 1, last_error: 'http_503' });
    expect(d1?.next_attempt_at.getTime()).toBe(clock.now().getTime() + 60_000);
    await job.runOnce(); // not due yet
    expect(callsTo(sub.endpoint)).toBe(1);
    clock.advance(61_000);
    await job.runOnce();
    const d2 = await deliveryOf(sub.endpoint);
    expect(d2).toMatchObject({ status: 'sent', attempts: 2 });
    const history = await attemptsOf(d2?.id ?? '');
    expect(history.map((h) => [h.attempt_no, h.outcome, h.status_code])).toEqual([
      [1, 'retry', 503],
      [2, 'sent', null],
    ]);
  });

  it('stops after the maximum number of tries and records the delivery as dead', async () => {
    const { sub } = await one('exhaust');
    fake.answer(
      sub.endpoint,
      ...Array.from({ length: 10 }, () => ({
        kind: 'retry' as const,
        errorClass: 'http_500',
        statusCode: 500,
      })),
    );
    for (let i = 0; i < 8; i += 1) {
      await job.runOnce();
      clock.advance(3 * 3_600_000);
    }
    const d = await deliveryOf(sub.endpoint);
    expect(d).toMatchObject({
      status: 'dead',
      attempts: 5,
      last_error: 'retries_exhausted:http_500',
    });
    expect(callsTo(sub.endpoint)).toBe(5);
    expect(await attemptsOf(d?.id ?? '')).toHaveLength(5);
  });

  it('does not retry a permanent failure', async () => {
    const { sub } = await one('permanent');
    fake.answer(sub.endpoint, { kind: 'permanent', errorClass: 'http_400', statusCode: 400 });
    await job.runOnce();
    clock.advance(3 * 3_600_000);
    await job.runOnce();
    expect(await deliveryOf(sub.endpoint)).toMatchObject({
      status: 'dead',
      attempts: 1,
      last_error: 'http_400',
    });
    expect(callsTo(sub.endpoint)).toBe(1);
  });

  it('revokes a subscription the push service says is gone', async () => {
    const { sub } = await one('gone');
    fake.answer(sub.endpoint, { kind: 'gone', errorClass: 'http_410', statusCode: 410 });
    await job.runOnce();
    const row = await ownerQuery<{ revoked_reason: string | null }>(
      `SELECT revoked_reason FROM push_subscription WHERE id = $1`,
      [sub.id],
    );
    expect(row[0]?.revoked_reason).toBe('gone');
    expect(await deliveryOf(sub.endpoint)).toMatchObject({ status: 'dead', attempts: 1 });
    clock.advanceDays(1);
    await job.runOnce(); // a new day, but this device is revoked
    expect(callsTo(sub.endpoint)).toBe(1);
  });

  it('treats a provider that throws as temporary, keeps the job alive and logs no secrets', async () => {
    // Nest's logger is process-wide and the other apps in this file replaced it: point it back here
    Logger.overrideLogger(new NestPinoLogger(createRootLogger('info', sink)));
    const { sub } = await one('boom');
    fake.answer(sub.endpoint, 'throw');
    const summary = await job.runOnce();
    expect(summary.failed).toBe(0);
    expect(await deliveryOf(sub.endpoint)).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'provider_error',
    });
    const text = logLines.join('');
    expect(text).toContain('push_retry');
    expect(text).not.toContain(sub.endpoint);
    expect(text).not.toContain(AUTH_SECRET);
    expect(text).not.toContain('provider exploded');
  });

  it('takes over a delivery whose worker died, but never one still being worked on', async () => {
    const { sub } = await one('crash');
    await job.runOnce();
    const d = await deliveryOf(sub.endpoint);
    expect(d?.status).toBe('sent');
    const lease = (until: number) =>
      ownerQuery(
        `UPDATE push_delivery SET status = 'sending', sent_at = NULL, locked_until = $2 WHERE id = $1`,
        [d?.id, new Date(until)],
      );
    await lease(clock.now().getTime() + 30_000); // a live worker holds it
    const before = fake.calls.length;
    await job.runOnce();
    expect(fake.calls.length).toBe(before);
    await lease(clock.now().getTime() - 1000); // that worker died
    await job.runOnce();
    expect(fake.calls.length).toBe(before + 1);
    expect((await deliveryOf(sub.endpoint))?.status).toBe('sent');
  });
});

describe('database protection', () => {
  it('the app role cannot delete alerts or rewrite history; rows are tenant-scoped', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await product(a.owner, 'RLS item', 10);
    await push(a.owner, [stockIn(pa, 1, -300)]);
    await alerts(a.owner);
    await subscribe(a.owner, subBody('rls'));
    const c = await api.db.appClient();
    const inBusiness = async (id: string) => {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [id]);
    };
    try {
      await inBusiness(b.businessId);
      expect((await c.query(`SELECT 1 FROM alert`)).rowCount).toBe(0);
      expect((await c.query(`SELECT 1 FROM push_subscription`)).rowCount).toBe(0);
      await c.query('ROLLBACK');
      for (const statement of [
        `DELETE FROM alert`,
        `DELETE FROM alert_user_state`,
        `UPDATE push_delivery_attempt SET outcome = 'sent'`,
        `UPDATE push_notice SET body = 'x'`,
        `DELETE FROM push_delivery`,
      ]) {
        await inBusiness(a.businessId);
        await expect(c.query(statement), statement).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK');
      }
    } finally {
      await c.end();
    }
  });

  it('constraints: one unresolved alert per condition, one notice per product and day, valid shapes', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Constraint item', 10);
    await push(s.owner, [stockIn(p, 1, -300)]);
    const [a] = forProduct(await alerts(s.owner), p);
    await expect(
      ownerQuery(
        `INSERT INTO alert (business_id, kind, product_id, condition_key, message, first_seen_at, last_seen_at)
         SELECT business_id, kind, product_id, condition_key, message, first_seen_at, last_seen_at
           FROM alert WHERE id = $1`,
        [a?.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      ownerQuery(
        `INSERT INTO alert (business_id, kind, product_id, batch_id, condition_key, message, first_seen_at, last_seen_at)
         VALUES ($1, 'low_stock', $2, gen_random_uuid(), 'k', 'm', now(), now())`,
        [s.businessId, p.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      ownerQuery(
        `INSERT INTO push_notice (business_id, product_id, local_day, reasons, title, body, created_at)
         VALUES ($1, $2, '2031-05-05', '[]', 't', 'b', now()), ($1, $2, '2031-05-05', '[]', 't', 'b', now())`,
        [s.businessId, p.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      ownerQuery(
        `INSERT INTO push_subscription (business_id, user_id, endpoint, p256dh, auth, created_at, last_registered_at)
         VALUES ($1, $2, 'http://insecure.example.com/x', 'a', 'b', now(), now())`,
        [s.businessId, s.ownerId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps the existing GET /alerts fields for clients', async () => {
    const s = await shop();
    const p = await product(s.owner, 'Shape item', 10);
    await push(s.owner, [stockIn(p, 1, -300, addDays(LAGOS_TODAY, 1))]);
    const list = forProduct(await alerts(s.owner), p);
    for (const a of list) {
      for (const key of ['id', 'kind', 'productId', 'message', 'createdAt']) {
        expect(a).toHaveProperty(key);
      }
    }
    expect(list.find((a) => a.kind === 'near_expiry')).toHaveProperty('batchId');
  });
});

describe('the worker process', () => {
  it('passes over only the businesses of the test that runs it', async () => {
    await shop();
    expect((await job.runOnce()).businesses).toBe(1);
  });

  it('boots from its own module, finds every business and runs one idempotent pass', async () => {
    const { NestFactory } = await import('@nestjs/core');
    const { WorkerModule } = await import('../../src/app.module.js');
    const worker = new FakePush();
    const ctx = await NestFactory.createApplicationContext(
      WorkerModule.forRoot(api.config, clock, worker),
      { logger: false },
    );
    try {
      const s = await shop();
      const p = await product(s.owner, 'Worker item', 10);
      await push(s.owner, [stockIn(p, 1, -300)]);
      const sub = await subscribe(s.owner, subBody('worker'));
      const wjob = ctx.get(AlertsJob);
      const first = await wjob.runOnce();
      expect(first.businesses).toBeGreaterThan(0);
      expect(first.failed).toBe(0);
      expect(worker.calls.filter((c) => c.endpoint === sub.endpoint)).toHaveLength(1);
      await wjob.runOnce();
      expect(worker.calls.filter((c) => c.endpoint === sub.endpoint)).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  });
});
