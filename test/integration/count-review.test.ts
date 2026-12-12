import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  confirmationEventId,
  COUNT_REVIEW_STALE_AFTER_HOURS,
} from '../../src/modules/inventory/domain/count-review.js';
import { startApi, type Api, type Session } from '../support/api.js';

/**
 * DEF-028 (D-067): stock count review through the real API and a real PostgreSQL (no mocks).
 * Mirrors the frontend's acceptance tests AUD-COUNT-01..10b on the server side: who may do what,
 * identity of the counter and of the confirmer, idempotency, stale counts, isolation, and the
 * database-level guards.
 */

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface Review {
  id: string;
  businessId: string;
  status: 'awaiting_confirmation' | 'confirmed' | 'returned';
  countedBy: { id: string; name: string };
  deviceId: string;
  scope: string;
  label?: string;
  startedAt: string;
  submittedAt: string;
  lines: {
    productId: string;
    unitId: string;
    countedQty: string;
    countedBase: string;
    expectedBase: string;
    countedAt: string;
    changesSinceCount?: {
      salesBase: string;
      otherMovementsBase: string;
      movementCount: number;
      lastMovementAt?: string;
    };
  }[];
  confirmedBy?: { id: string; name: string };
  confirmedAt?: string;
  eventIds?: string[];
  returnedBy?: { id: string; name: string };
  returnedAt?: string;
  returnReason?: string;
  stale?: boolean;
  staleReasons?: string[];
  staleThresholdHours: number;
}
interface ErrorBody {
  code: string;
}

const req = (
  method: 'GET' | 'POST',
  url: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  api.app.inject({
    method,
    url,
    remoteAddress: '10.0.0.1',
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: { authorization: `Bearer ${token}`, ...headers },
  });

/** Runs SQL as the schema owner inside one business (row-level security is forced). */
async function asOwnerOf<T extends object>(
  businessId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
    const r = await c.query<T>(sql, params);
    await c.query('COMMIT');
    return r.rows;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}

interface Shop {
  businessId: string;
  owner: Session;
  manager: Session;
  attendant: Session;
  attendant2: Session;
}
async function shop(): Promise<Shop> {
  const t = await api.register();
  return {
    businessId: t.businessId,
    owner: t.owner,
    manager: await api.addStaff(t.owner.accessToken, 'manager', { displayName: 'Tunde' }),
    attendant: await api.addStaff(t.owner.accessToken, 'attendant', { displayName: 'Amaka' }),
    attendant2: await api.addStaff(t.owner.accessToken, 'attendant', { displayName: 'Kemi' }),
  };
}

interface Prod {
  id: string;
  kg: string;
  bag: string;
}
async function product(token: string): Promise<Prod> {
  const id = randomUUID();
  const kg = randomUUID();
  const bag = randomUUID();
  const res = await req('POST', '/products', token, {
    id,
    name: `Garri ${id.slice(0, 6)}`,
    category: '',
    reorderLevelBase: 0,
    isFavourite: false,
    units: [
      { id: kg, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
      {
        id: bag,
        name: 'bag',
        factor: 50,
        isBase: false,
        isDefaultSale: false,
        allowFraction: false,
      },
    ],
  });
  expect(res.statusCode, res.body).toBe(204);
  return { id, kg, bag };
}

const minutesAgo = (m: number): string =>
  new Date(api.clock.now().getTime() - m * 60_000).toISOString();

const event = (type: 'stock_in' | 'sale', p: Prod, qty: number, at: string) => ({
  id: randomUUID(),
  type,
  productId: p.id,
  occurredAt: at,
  payload:
    type === 'stock_in'
      ? { batchId: randomUUID(), unitId: p.kg, qty, qtyBase: qty, totalCostMinor: qty * 100 }
      : { unitId: p.kg, qty, qtyBase: qty, unitPriceMinor: 500, totalMinor: qty * 500 },
});
async function push(token: string, events: unknown[]) {
  const res = await req('POST', '/sync/events', token, { events });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ accepted: string[]; rejected: { id: string; code: string }[] }>();
}

/** The phone's CountReviewRequest (frontend src/lib/counts/review.ts), quantities as decimal strings. */
function countRequest(
  counter: Session,
  businessId: string,
  lines: { p: Prod; qty: string; base?: string; unit?: string; expected?: string; at?: string }[],
  overrides: Record<string, unknown> = {},
) {
  const at = minutesAgo(30);
  return {
    id: randomUUID(),
    businessId,
    countedByUserId: counter.user.id,
    deviceId: 'phone-1',
    scope: 'partial',
    label: 'Shelf 1',
    startedAt: minutesAgo(40),
    submittedAt: minutesAgo(10),
    lines: lines.map((l) => ({
      productId: l.p.id,
      unitId: l.unit ?? l.p.kg,
      countedQty: l.qty,
      countedBase: l.base ?? l.qty,
      expectedBase: l.expected ?? '0',
      countedAt: l.at ?? at,
    })),
    ...overrides,
  };
}

async function submit(token: string, body: unknown): Promise<Review> {
  const res = await req('POST', '/stock/counts', token, body);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Review>();
}
const onHand = async (token: string, p: Prod): Promise<number | undefined> =>
  (await req('GET', '/stock', token))
    .json<{ productId: string; qtyOnHandBase: number }[]>()
    .find((l) => l.productId === p.id)?.qtyOnHandBase;
const countEvents = (s: Shop, reviewId: string) =>
  asOwnerOf<{ id: string; user_id: string; occurred_at: Date; payload: Record<string, unknown> }>(
    s.businessId,
    `SELECT id, user_id, occurred_at, payload FROM stock_event
     WHERE type = 'count' AND payload->>'countReviewId' = $1 AND business_id = $2`,
    [reviewId, s.businessId],
  );

describe('sending a count for review (POST /stock/counts)', () => {
  it('an attendant sends their count: awaiting confirmation, counter from the session, stock unchanged', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    await push(s.owner.accessToken, [event('stock_in', p, 10, minutesAgo(120))]);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '7', expected: '10' }]);
    const r = await submit(s.attendant.accessToken, body);
    expect(r).toMatchObject({
      id: body.id,
      businessId: s.businessId,
      status: 'awaiting_confirmation',
      countedBy: { id: s.attendant.user.id, name: 'Amaka' },
      deviceId: s.attendant.deviceId, // the session's device, not the one the phone named
      scope: 'partial',
      label: 'Shelf 1',
      staleThresholdHours: COUNT_REVIEW_STALE_AFTER_HOURS,
      stale: false,
      staleReasons: [],
    });
    expect(r.lines).toEqual([
      expect.objectContaining({
        productId: p.id,
        countedQty: '7',
        countedBase: '7',
        expectedBase: '10',
      }),
    ]);
    expect(await onHand(s.owner.accessToken, p)).toBe(10);
    const audit = await asOwnerOf<{ action: string; outcome: string }>(
      s.businessId,
      `SELECT action, outcome FROM audit_log WHERE action = 'count.review_submitted' AND business_id = $1`,
      [s.businessId],
    );
    expect(audit).toEqual([{ action: 'count.review_submitted', outcome: 'success' }]);
  });

  it('keeps quantities as exact decimal strings (D-055), and refuses more than 6 places or numbers', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const q = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [
      { p, qty: '0.125', expected: '1000000' },
      { p: q, qty: '12.5', expected: '-2.25' },
    ]);
    await submit(s.attendant.accessToken, body);
    const got = (
      await req('GET', `/stock/counts/${body.id}`, s.attendant.accessToken)
    ).json<Review>();
    const byProduct = new Map(got.lines.map((l) => [l.productId, l]));
    expect(byProduct.get(p.id)).toMatchObject({
      countedQty: '0.125',
      countedBase: '0.125',
      expectedBase: '1000000',
    });
    expect(byProduct.get(q.id)).toMatchObject({
      countedQty: '12.5',
      countedBase: '12.5',
      expectedBase: '-2.25',
    });
    for (const bad of ['1.1234567', '-1', '1e3', 7]) {
      const res = await req(
        'POST',
        '/stock/counts',
        s.attendant.accessToken,
        countRequest(s.attendant, s.businessId, [{ p, qty: bad as string }]),
      );
      expect(res.statusCode, String(bad)).toBe(400);
      expect(res.json<ErrorBody>().code).toBe('validation_failed');
    }
  });

  it('checks each line against the unit factor and the business catalogue', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const ok = countRequest(s.attendant, s.businessId, [{ p, qty: '2', base: '100', unit: p.bag }]);
    expect((await submit(s.attendant.accessToken, ok)).lines[0]).toMatchObject({
      countedQty: '2',
      countedBase: '100',
    });
    const wrongFactor = countRequest(s.attendant, s.businessId, [
      { p, qty: '2', base: '3', unit: p.bag },
    ]);
    expect(
      (await req('POST', '/stock/counts', s.attendant.accessToken, wrongFactor)).statusCode,
    ).toBe(422);
    const other = await shop();
    const foreign = await product(other.owner.accessToken);
    const elsewhere = countRequest(s.attendant, s.businessId, [{ p: foreign, qty: '1' }]);
    const res = await req('POST', '/stock/counts', s.attendant.accessToken, elsewhere);
    expect(res.statusCode).toBe(422);
    expect(res.json<ErrorBody>().code).toBe('invalid_reference');
  });

  it('refuses a count naming another person as the counter (403 user_mismatch, audited) or another business', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const forged = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    const res = await req('POST', '/stock/counts', s.manager.accessToken, forged);
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().code).toBe('user_mismatch');
    const wrong = countRequest(s.attendant, randomUUID(), [{ p, qty: '1' }]);
    const res2 = await req('POST', '/stock/counts', s.attendant.accessToken, wrong);
    expect(res2.statusCode).toBe(403);
    expect(res2.json<ErrorBody>().code).toBe('wrong_business');
    const audit = await asOwnerOf<{ actor_user_id: string; outcome: string; reason: string }>(
      s.businessId,
      `SELECT actor_user_id, outcome, metadata->>'reason' AS reason FROM audit_log
       WHERE action = 'count.review_identity_denied' AND business_id = $1 ORDER BY metadata->>'reason'`,
      [s.businessId],
    );
    expect(audit).toEqual([
      { actor_user_id: s.manager.user.id, outcome: 'denied', reason: 'user_mismatch' },
      { actor_user_id: s.attendant.user.id, outcome: 'denied', reason: 'wrong_business' },
    ]);
    expect((await req('GET', `/stock/counts/${forged.id}`, s.owner.accessToken)).statusCode).toBe(
      404,
    ); // nothing was stored
  });

  it('is idempotent by count id: a retry returns the stored review; different content is a 409 and the original stays', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '7' }]);
    const first = await submit(s.attendant.accessToken, body);
    const again = await submit(s.attendant.accessToken, {
      ...body,
      lines: [{ ...body.lines[0], countedQty: '7.000', countedBase: '07' }],
    });
    expect(again.id).toBe(first.id);
    expect(again.lines).toEqual(first.lines);
    const changed = { ...body, lines: [{ ...body.lines[0], countedQty: '8', countedBase: '8' }] };
    const res = await req('POST', '/stock/counts', s.attendant.accessToken, changed);
    expect(res.statusCode).toBe(409);
    expect(res.json<ErrorBody>().code).toBe('idempotency_conflict');
    const stored = (
      await req('GET', `/stock/counts/${body.id}`, s.owner.accessToken)
    ).json<Review>();
    expect(stored.lines[0]?.countedQty).toBe('7');
    const rows = await asOwnerOf(
      s.businessId,
      'SELECT 1 FROM count_review WHERE id = $1 AND business_id = $2',
      [body.id, s.businessId],
    );
    expect(rows).toHaveLength(1);
  });

  it('another business may reuse the same count id without seeing or touching this one', async () => {
    const a = await shop();
    const b = await shop();
    const pa = await product(a.owner.accessToken);
    const pb = await product(b.owner.accessToken);
    const body = countRequest(a.attendant, a.businessId, [{ p: pa, qty: '3' }]);
    await submit(a.attendant.accessToken, body);
    const reuse = countRequest(b.attendant, b.businessId, [{ p: pb, qty: '4' }], { id: body.id });
    const mine = await submit(b.attendant.accessToken, reuse);
    expect(mine).toMatchObject({
      id: body.id,
      businessId: b.businessId,
      countedBy: { id: b.attendant.user.id },
    });
    const theirs = (
      await req('GET', `/stock/counts/${body.id}`, a.owner.accessToken)
    ).json<Review>();
    expect(theirs.lines[0]).toMatchObject({ productId: pa.id, countedQty: '3' });
  });
});

describe('who sees which count (decision 12)', () => {
  it('owners and managers see every count; an attendant only their own; anyone else gets 404', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const amaka = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    const tunde = countRequest(s.manager, s.businessId, [{ p, qty: '2' }]);
    await submit(s.attendant.accessToken, amaka);
    await submit(s.manager.accessToken, tunde);
    const ids = async (token: string, q = '') =>
      (await req('GET', `/stock/counts${q}`, token))
        .json<Review[]>()
        .map((r) => r.id)
        .sort();
    expect(await ids(s.owner.accessToken)).toEqual([amaka.id, tunde.id].sort());
    expect(await ids(s.manager.accessToken)).toEqual([amaka.id, tunde.id].sort());
    expect(await ids(s.attendant.accessToken)).toEqual([amaka.id]);
    expect(await ids(s.attendant2.accessToken)).toEqual([]);
    expect(await ids(s.owner.accessToken, '?status=confirmed')).toEqual([]);
    expect((await req('GET', '/stock/counts?status=bogus', s.owner.accessToken)).statusCode).toBe(
      400,
    );
    for (const [token, id, status] of [
      [s.attendant.accessToken, amaka.id, 200],
      [s.attendant.accessToken, tunde.id, 404],
      [s.attendant2.accessToken, amaka.id, 404],
      [s.manager.accessToken, amaka.id, 200],
      [s.owner.accessToken, amaka.id, 200],
    ] as const) {
      expect((await req('GET', `/stock/counts/${id}`, token)).statusCode, id).toBe(status);
    }
  });

  it('another business sees nothing and can act on nothing (404 everywhere)', async () => {
    const s = await shop();
    const other = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    await submit(s.attendant.accessToken, body);
    expect((await req('GET', '/stock/counts', other.owner.accessToken)).json<Review[]>()).toEqual(
      [],
    );
    expect((await req('GET', `/stock/counts/${body.id}`, other.owner.accessToken)).statusCode).toBe(
      404,
    );
    expect(
      (await req('POST', `/stock/counts/${body.id}/confirm`, other.owner.accessToken, {}))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await req('POST', `/stock/counts/${body.id}/return`, other.owner.accessToken, {
          reason: 'x',
        })
      ).statusCode,
    ).toBe(404);
    // and at the database level, with the runtime role inside the other business
    const c = await api.db.appClient();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.business_id', $1, true)`, [other.businessId]);
      expect((await c.query('SELECT 1 FROM count_review WHERE id = $1', [body.id])).rowCount).toBe(
        0,
      );
      expect(
        (await c.query('SELECT 1 FROM count_review_line WHERE count_review_id = $1', [body.id]))
          .rowCount,
      ).toBe(0);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });
});

describe('confirming (POST /stock/counts/:id/confirm)', () => {
  it.each(['manager', 'owner'] as const)(
    "a %s confirms an attendant's count: stock set; the confirmer authors the events, the counter is kept",
    async (role) => {
      const s = await shop();
      const p = await product(s.owner.accessToken);
      const q = await product(s.owner.accessToken);
      await push(s.owner.accessToken, [
        event('stock_in', p, 10, minutesAgo(120)),
        event('stock_in', q, 4, minutesAgo(120)),
      ]);
      const body = countRequest(s.attendant, s.businessId, [
        { p, qty: '7', expected: '10', at: minutesAgo(30) },
        { p: q, qty: '4.5', expected: '4', at: minutesAgo(29) },
      ]);
      await submit(s.attendant.accessToken, body);
      const confirmer = s[role];
      const res = await req(
        'POST',
        `/stock/counts/${body.id}/confirm`,
        confirmer.accessToken,
        {},
        { 'idempotency-key': `confirm:${body.id}` },
      );
      expect(res.statusCode, res.body).toBe(200);
      const r = res.json<Review>();
      const expectedIds = [p.id, q.id].map((pid) =>
        confirmationEventId(s.businessId, body.id, pid),
      );
      expect(r).toMatchObject({
        status: 'confirmed',
        countedBy: { id: s.attendant.user.id, name: 'Amaka' },
        confirmedBy: { id: confirmer.user.id },
      });
      expect([...(r.eventIds ?? [])].sort()).toEqual([...expectedIds].sort());
      expect(r.stale).toBeUndefined(); // staleness is only shown while awaiting confirmation
      const events = await countEvents(s, body.id);
      expect(events.map((e) => e.id).sort()).toEqual([...expectedIds].sort());
      for (const e of events) {
        expect(e.user_id).toBe(confirmer.user.id);
        expect(e.payload).toMatchObject({
          countedByUserId: s.attendant.user.id,
          countReviewId: body.id,
          countSessionId: body.id,
        });
      }
      const pEvent = events.find((e) => e.payload.unitId === p.kg);
      const countedAt = body.lines[0]?.countedAt;
      expect(pEvent?.occurred_at.toISOString()).toBe(countedAt); // counting time kept
      expect(r.confirmedAt).not.toBe(countedAt); // confirmation time kept apart
      expect(await onHand(s.owner.accessToken, p)).toBe(7);
      expect(await onHand(s.owner.accessToken, q)).toBe(4.5);
      // downstream: the movements and the variance read show the confirmed count
      const mv = (await req('GET', `/stock/${p.id}/movements`, s.manager.accessToken)).json<
        { type: string; countedBase?: string; userId: string }[]
      >();
      expect(mv.find((m) => m.type === 'count')).toMatchObject({
        countedBase: '7',
        userId: confirmer.user.id,
      });
      const v = await req('GET', `/stock/counts/${body.id}/variance`, s.manager.accessToken);
      expect(v.statusCode).toBe(200);
      expect(
        v.json<{ productId: string; varianceBase: string }[]>().find((l) => l.productId === p.id),
      ).toMatchObject({ varianceBase: '-3' });
      expect(
        (await req('GET', `/stock/counts/${body.id}/variance`, s.attendant.accessToken)).statusCode,
      ).toBe(403);
      const audit = await asOwnerOf<{ actor_user_id: string; target_user_id: string }>(
        s.businessId,
        `SELECT actor_user_id, target_user_id FROM audit_log WHERE action = 'count.review_confirmed' AND business_id = $1`,
        [s.businessId],
      );
      expect(audit).toEqual([
        { actor_user_id: confirmer.user.id, target_user_id: s.attendant.user.id },
      ]);
    },
  );

  it('attendants can neither confirm nor return, not even their own count (403)', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    await submit(s.attendant.accessToken, body);
    for (const token of [s.attendant.accessToken, s.attendant2.accessToken]) {
      const c = await req('POST', `/stock/counts/${body.id}/confirm`, token, {});
      expect(c.statusCode).toBe(403);
      const r = await req('POST', `/stock/counts/${body.id}/return`, token, { reason: 'x' });
      expect(r.statusCode).toBe(403);
    }
    expect(
      (await req('GET', `/stock/counts/${body.id}`, s.owner.accessToken)).json<Review>().status,
    ).toBe('awaiting_confirmation');
    expect(await countEvents(s, body.id)).toEqual([]);
  });

  it('confirming again changes nothing; concurrent confirmations post one set of events', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '5' }]);
    await submit(s.attendant.accessToken, body);
    const [a, b] = await Promise.all([
      req('POST', `/stock/counts/${body.id}/confirm`, s.manager.accessToken, {}),
      req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {}),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    const winner = a.json<Review>().confirmedBy;
    expect(b.json<Review>().confirmedBy).toEqual(winner);
    const again = (
      await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {})
    ).json<Review>();
    expect(again.confirmedBy).toEqual(winner);
    expect(again.confirmedAt).toBe(a.json<Review>().confirmedAt);
    expect(await countEvents(s, body.id)).toHaveLength(1);
    expect(await onHand(s.owner.accessToken, p)).toBe(5);
  });

  it('a returned count cannot be confirmed (409) and leaves stock alone; the counter sees the reason', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    await push(s.owner.accessToken, [event('stock_in', p, 10, minutesAgo(120))]);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '2' }]);
    await submit(s.attendant.accessToken, body);
    expect(
      (await req('POST', `/stock/counts/${body.id}/return`, s.manager.accessToken, {})).statusCode,
    ).toBe(400);
    expect(
      (
        await req('POST', `/stock/counts/${body.id}/return`, s.manager.accessToken, {
          reason: '  ',
        })
      ).statusCode,
    ).toBe(400);
    const ret = await req('POST', `/stock/counts/${body.id}/return`, s.manager.accessToken, {
      reason: 'Shelf 3 was not counted',
    });
    expect(ret.statusCode, ret.body).toBe(200);
    expect(ret.json<Review>()).toMatchObject({
      status: 'returned',
      returnedBy: { id: s.manager.user.id },
      returnReason: 'Shelf 3 was not counted',
    });
    const again = (
      await req('POST', `/stock/counts/${body.id}/return`, s.owner.accessToken, { reason: 'other' })
    ).json<Review>();
    expect(again).toMatchObject({
      returnedBy: { id: s.manager.user.id },
      returnReason: 'Shelf 3 was not counted',
    });
    const c = await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {
      acknowledgeChangesSinceCount: true,
    });
    expect(c.statusCode).toBe(409);
    expect(await countEvents(s, body.id)).toEqual([]);
    expect(await onHand(s.owner.accessToken, p)).toBe(10);
    const mine = (await req('GET', '/stock/counts', s.attendant.accessToken)).json<Review[]>();
    expect(mine.find((r) => r.id === body.id)).toMatchObject({
      status: 'returned',
      returnReason: 'Shelf 3 was not counted',
    });
    // a confirmed count cannot be returned
    const d = countRequest(s.attendant, s.businessId, [{ p, qty: '3' }]);
    await submit(s.attendant.accessToken, d);
    await req('POST', `/stock/counts/${d.id}/confirm`, s.owner.accessToken, {});
    expect(
      (await req('POST', `/stock/counts/${d.id}/return`, s.owner.accessToken, { reason: 'x' }))
        .statusCode,
    ).toBe(409);
  });
});

describe('stale counts (decisions 11 and 13)', () => {
  it('a sale after counting makes the count stale by movement; confirming needs explicit acknowledgement', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    await push(s.owner.accessToken, [event('stock_in', p, 10, minutesAgo(120))]);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '7', at: minutesAgo(60) }]);
    await submit(s.attendant.accessToken, body);
    await push(s.manager.accessToken, [event('sale', p, 1, minutesAgo(20))]);
    const item = (
      await req('GET', `/stock/counts/${body.id}`, s.manager.accessToken)
    ).json<Review>();
    expect(item).toMatchObject({
      stale: true,
      staleReasons: ['stock_movement_detected'],
      staleThresholdHours: 24,
    });
    expect(item.lines[0]?.changesSinceCount).toMatchObject({
      salesBase: '1',
      otherMovementsBase: '0',
      movementCount: 1,
    });
    const refused = await req(
      'POST',
      `/stock/counts/${body.id}/confirm`,
      s.manager.accessToken,
      {},
    );
    expect(refused.statusCode).toBe(409);
    expect(refused.json<ErrorBody>().code).toBe('stale_count_unacknowledged');
    expect(await countEvents(s, body.id)).toEqual([]);
    const ok = await req('POST', `/stock/counts/${body.id}/confirm`, s.manager.accessToken, {
      acknowledgeChangesSinceCount: true,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json<Review>().status).toBe('confirmed');
    expect(await onHand(s.owner.accessToken, p)).toBe(6); // the count as of its time, the later sale on top
    const audit = await asOwnerOf<{ stale: string; reasons: string; ack: string }>(
      s.businessId,
      `SELECT metadata->>'stale' AS stale, metadata->>'staleReasons' AS reasons, metadata->>'acknowledged' AS ack
       FROM audit_log WHERE action = 'count.review_confirmed' AND business_id = $1`,
      [s.businessId],
    );
    expect(audit).toEqual([{ stale: 'true', reasons: 'stock_movement_detected', ack: 'true' }]);
  });

  it('a count older than the central threshold is stale for its age alone (a separate reason)', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    await push(s.owner.accessToken, [event('stock_in', p, 10, minutesAgo(40 * 60))]);
    const old = minutesAgo(30 * 60);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '4', at: old }], {
      startedAt: minutesAgo(31 * 60),
    });
    const r = await submit(s.attendant.accessToken, body);
    expect(r).toMatchObject({
      stale: true,
      staleReasons: ['age_threshold_exceeded'],
      staleThresholdHours: COUNT_REVIEW_STALE_AFTER_HOURS,
    });
    expect(r.lines[0]?.changesSinceCount).toMatchObject({ movementCount: 0 });
    const refused = await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {
      acknowledgeChangesSinceCount: false,
    });
    expect(refused.json<ErrorBody>().code).toBe('stale_count_unacknowledged');
    const ok = await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {
      acknowledgeChangesSinceCount: true,
    });
    expect(ok.json<Review>()).toMatchObject({ status: 'confirmed' });
  });

  it('a fresh count with no later movement is not stale and needs no acknowledgement', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    expect(await submit(s.attendant.accessToken, body)).toMatchObject({
      stale: false,
      staleReasons: [],
    });
    expect(
      (await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {})).statusCode,
    ).toBe(200);
  });
});

describe('the sync API cannot be used to bypass a review', () => {
  it('refuses a pushed count event that names a count review, or another person as the counter', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const base = {
      type: 'count',
      productId: p.id,
      occurredAt: minutesAgo(5),
    };
    const named = {
      ...base,
      id: randomUUID(),
      payload: {
        countSessionId: 'x',
        countReviewId: randomUUID(),
        expectedBase: 0,
        countedBase: 1,
        unitId: p.kg,
        countedQty: 1,
      },
    };
    const other = {
      ...base,
      id: randomUUID(),
      payload: {
        countSessionId: 'x',
        countedByUserId: s.attendant.user.id,
        expectedBase: 0,
        countedBase: 1,
        unitId: p.kg,
        countedQty: 1,
      },
    };
    const own = {
      ...base,
      id: randomUUID(),
      payload: {
        countSessionId: 'x',
        countedByUserId: s.owner.user.id,
        expectedBase: 0,
        countedBase: 1,
        unitId: p.kg,
        countedQty: 1,
      },
    };
    const res = await push(s.owner.accessToken, [named, other, own]);
    expect(res.rejected.map((r) => [r.id, r.code])).toEqual([
      [named.id, 'bad_payload'],
      [other.id, 'user_mismatch'],
    ]);
    expect(res.accepted).toEqual([own.id]);
  });
});

describe('database guards (B3)', () => {
  it('refuses a second count event for the same review line, changes to a decided review, and any delete', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '5' }]);
    await submit(s.attendant.accessToken, body);
    await req('POST', `/stock/counts/${body.id}/confirm`, s.owner.accessToken, {});
    const dupId = randomUUID();
    await expect(
      asOwnerOf(
        s.businessId,
        `INSERT INTO stock_event (id, business_id, client_event_id, device_id, user_id, type, product_id, payload, occurred_at, seq)
         VALUES ($1, $2, $1, $3, $4, 'count', $5, $6, now(), 999999)`,
        [
          dupId,
          s.businessId,
          s.owner.deviceId,
          s.owner.user.id,
          p.id,
          JSON.stringify({
            countSessionId: body.id,
            countReviewId: body.id,
            expectedBase: 0,
            countedBase: 9,
            unitId: p.kg,
            countedQty: 9,
          }),
        ],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      asOwnerOf(s.businessId, `UPDATE count_review SET label = 'changed' WHERE id = $1`, [body.id]),
    ).rejects.toMatchObject({ code: 'AF001' });
    await expect(
      asOwnerOf(
        s.businessId,
        `UPDATE count_review SET status = 'returned', return_reason = 'x', returned_by_user_id = counted_by_user_id, returned_at = now(), confirmed_by_user_id = NULL, confirmed_at = NULL, event_ids = NULL WHERE id = $1`,
        [body.id],
      ),
    ).rejects.toMatchObject({ code: 'AF001' });
    await expect(
      asOwnerOf(s.businessId, `DELETE FROM count_review WHERE id = $1`, [body.id]),
    ).rejects.toMatchObject({ code: 'AF001' });
    await expect(
      asOwnerOf(
        s.businessId,
        `UPDATE count_review_line SET counted_qty = 1 WHERE count_review_id = $1`,
        [body.id],
      ),
    ).rejects.toMatchObject({ code: 'AF001' });
    await expect(
      asOwnerOf(s.businessId, `DELETE FROM count_review_line WHERE count_review_id = $1`, [
        body.id,
      ]),
    ).rejects.toMatchObject({ code: 'AF001' });
  });

  it('refuses an inconsistent decision and a line added after the decision', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const q = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '5' }]);
    await submit(s.attendant.accessToken, body);
    // confirmed without a confirmer: CHECK
    await expect(
      asOwnerOf(s.businessId, `UPDATE count_review SET status = 'confirmed' WHERE id = $1`, [
        body.id,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    // editing a pending review's content (not a decision): trigger
    await expect(
      asOwnerOf(s.businessId, `UPDATE count_review SET counted_by_user_id = $2 WHERE id = $1`, [
        body.id,
        s.manager.user.id,
      ]),
    ).rejects.toMatchObject({ code: 'AF001' });
    await req('POST', `/stock/counts/${body.id}/return`, s.owner.accessToken, {
      reason: 'recount',
    });
    await expect(
      asOwnerOf(
        s.businessId,
        `INSERT INTO count_review_line (business_id, count_review_id, product_id, unit_id, counted_qty, counted_base, expected_base, counted_at)
         VALUES ($1, $2, $3, $4, 1, 1, 0, now())`,
        [s.businessId, body.id, q.id, q.kg],
      ),
    ).rejects.toMatchObject({ code: 'AF001' });
  });
});

describe('final review: compatibility with the phone (DEF-028)', () => {
  it('accepts the long label the phone builds from many categories (kept, shortened to 200 characters)', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const label = Array.from({ length: 30 }, (_, i) => `Category number ${String(i)}`).join(', ');
    expect(label.length).toBeGreaterThan(200);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }], { label });
    const r = await submit(s.attendant.accessToken, body);
    expect(r.label).toBe(label.slice(0, 200));
    expect((await submit(s.attendant.accessToken, body)).id).toBe(body.id); // a retry is still a retry
  });

  it('a retry racing the first send returns the stored review instead of failing', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '2' }]);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => req('POST', '/stock/counts', s.attendant.accessToken, body)),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    const rows = await asOwnerOf(
      s.businessId,
      'SELECT 1 FROM count_review WHERE id = $1 AND business_id = $2',
      [body.id, s.businessId],
    );
    expect(rows).toHaveLength(1);
  });

  it('a client cannot take a confirmation event id in advance (server-reserved UUIDv5 ids are refused)', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const body = countRequest(s.attendant, s.businessId, [{ p, qty: '3' }]);
    await submit(s.attendant.accessToken, body);
    const squat = {
      ...event('sale', p, 1, minutesAgo(5)),
      id: confirmationEventId(s.businessId, body.id, p.id),
    };
    const res = await push(s.attendant.accessToken, [squat]);
    expect(res.accepted).toEqual([]);
    expect(res.rejected.map((r) => r.code)).toEqual(['bad_payload']);
    const ok = await req('POST', `/stock/counts/${body.id}/confirm`, s.manager.accessToken, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await countEvents(s, body.id)).toHaveLength(1);
  });
});

describe('refused confirm and return attempts are audited (DEF-028)', () => {
  const denied = (s: Shop) =>
    asOwnerOf<{
      action: string;
      outcome: string;
      actor_user_id: string;
      business_id: string;
      created_at: Date;
      metadata: Record<string, unknown>;
    }>(
      s.businessId,
      `SELECT action, outcome, actor_user_id, business_id, created_at, metadata FROM audit_log
       WHERE business_id = $1 AND action IN ('count.review_confirm_denied', 'count.review_return_denied')
       ORDER BY action`,
      [s.businessId],
    );

  it.each([
    [
      'confirm',
      'count.review_confirm_denied',
      { acknowledgeChangesSinceCount: true, note: 'private words' },
    ],
    ['return', 'count.review_return_denied', { reason: 'private words' }],
  ] as const)(
    'an attendant %s attempt is refused (403) and audited with actor and resource',
    async (op, action, body) => {
      const s = await shop();
      const p = await product(s.owner.accessToken);
      const c = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
      await submit(s.attendant.accessToken, c);
      const res = await req('POST', `/stock/counts/${c.id}/${op}`, s.attendant.accessToken, body);
      expect(res.statusCode).toBe(403);
      expect(res.json<ErrorBody>().code).toBe('forbidden');
      const rows = await denied(s);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row).toMatchObject({
        action,
        outcome: 'denied',
        actor_user_id: s.attendant.user.id,
        business_id: s.businessId,
      });
      expect(row?.created_at).toBeInstanceOf(Date);
      expect(row?.metadata).toEqual({
        permission: 'count.submit',
        role: 'attendant',
        resourceType: 'count_review',
        resourceId: c.id,
        deviceId: s.attendant.deviceId,
      });
      expect(JSON.stringify(row)).not.toContain('private words');
      expect(
        (await req('GET', `/stock/counts/${c.id}`, s.owner.accessToken)).json<Review>().status,
      ).toBe('awaiting_confirmation');
    },
  );

  it('owners and managers still confirm and return, and nothing is recorded as denied', async () => {
    const s = await shop();
    const p = await product(s.owner.accessToken);
    const a = countRequest(s.attendant, s.businessId, [{ p, qty: '1' }]);
    const b = countRequest(s.attendant, s.businessId, [{ p, qty: '2' }]);
    await submit(s.attendant.accessToken, a);
    await submit(s.attendant.accessToken, b);
    expect(
      (await req('POST', `/stock/counts/${a.id}/confirm`, s.manager.accessToken, {})).statusCode,
    ).toBe(200);
    expect(
      (
        await req('POST', `/stock/counts/${b.id}/return`, s.owner.accessToken, {
          reason: 'recount',
        })
      ).statusCode,
    ).toBe(200);
    expect(await denied(s)).toEqual([]);
  });
});
