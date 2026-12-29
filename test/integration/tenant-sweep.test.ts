import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlertsJob } from '../../src/modules/alerts/alerts.job.js';
import { startApi, type Api } from '../support/api.js';
import { discoverRoutes } from '../support/routes.js';

/**
 * Prompt 9, Group 1: a sweep of EVERY route for tenant isolation.
 *
 * Two businesses are built with the same shape of data (A: Nigeria/NGN, B: UK/GBP), each with an
 * Owner, a Manager and an Attendant. Business B's strings carry a unique marker. Then, as each of
 * A's three roles:
 *   - every list/report route must return nothing of B (no marker, no B id);
 *   - every route that takes an id is called with B's real ids and must refuse (never 2xx with
 *     B's data), and must not reveal any B marker;
 *   - every write route is called (with B's ids, and with B's business id in the body) and B's
 *     database rows must be byte-for-byte unchanged afterwards.
 * A completeness test fails if a route exists that this table does not classify, so a new route
 * cannot escape the sweep. A final test checks the database role directly: the application role
 * can neither see nor change another business's rows in any table that has a business_id column.
 */

type Cls = 'public' | 'operator' | 'own-only' | 'list' | 'by-id' | 'write';
interface Spec {
  cls: Cls;
  /** why a route is excluded, or what it is */
  why?: string;
  url?: string;
  body?: unknown;
}

const tag = randomBytes(4).toString('hex');
let api: Api;
let job: AlertsJob;
beforeAll(async () => {
  api = await startApi();
  job = api.app.get(AlertsJob, { strict: false });
});
afterAll(async () => {
  await api.close();
});

let n = 0;
const req = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  token: string,
  body?: unknown,
) =>
  api.app.inject({
    method,
    url,
    remoteAddress: `10.1.${Math.floor(++n / 250)}.${(n % 250) + 1}`,
    ...(body === undefined ? {} : { payload: body as Record<string, unknown> }),
    headers: { authorization: `Bearer ${token}` },
  });

const ago = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();

interface Shop {
  label: string;
  marker: string;
  businessId: string;
  owner: string;
  manager: string;
  attendant: string;
  ownerId: string;
  managerId: string;
  attendantId: string;
  ids: Record<string, string>;
  /** every id and marker belonging to this business */
  needles: string[];
}

async function seed(label: string, overrides: Record<string, unknown>): Promise<Shop> {
  const marker = `${label}-MARKER-${tag}`;
  const t = await api.register({
    businessName: `${marker} Foods`,
    ownerName: `${marker} Owner`,
    ...overrides,
  });
  const manager = await api.addStaff(t.owner.accessToken, 'manager', {
    displayName: `${marker} Manager`,
  });
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant', {
    displayName: `${marker} Attendant`,
  });
  const s: Shop = {
    label,
    marker,
    businessId: t.businessId,
    owner: t.owner.accessToken,
    manager: manager.accessToken,
    attendant: attendant.accessToken,
    ownerId: t.owner.user.id,
    managerId: manager.user.id,
    attendantId: attendant.user.id,
    ids: {},
    needles: [],
  };
  const ok = (r: { statusCode: number; body: string }, ...codes: number[]): void => {
    expect(codes, `${label}: ${r.statusCode} ${r.body}`).toContain(r.statusCode);
  };

  const mkProduct = async (name: string, reorder = 0) => {
    const id = randomUUID();
    const unit = randomUUID();
    ok(
      await req('POST', '/products', s.owner, {
        id,
        name,
        category: '',
        reorderLevelBase: reorder,
        isFavourite: false,
        units: [
          {
            id: unit,
            name: 'kg',
            factor: 1,
            isBase: true,
            isDefaultSale: true,
            allowFraction: true,
          },
        ],
      }),
      204,
    );
    return { id, unit };
  };
  const event = (
    type: string,
    p: { id: string },
    when: number,
    payload: Record<string, unknown>,
  ) => ({ id: randomUUID(), type, productId: p.id, occurredAt: ago(when), payload });
  const push = async (events: unknown[]) => {
    const r = await req('POST', '/sync/events', s.owner, { events });
    ok(r, 200);
  };

  const cat = await req('POST', '/categories', s.owner, { name: `${marker} Grains` });
  ok(cat, 201);
  s.ids.category = cat.json<{ id: string }>().id;

  const rice = await mkProduct(`${marker} Rice`);
  const milk = await mkProduct(`${marker} Milk`);
  const ghost = await mkProduct(`${marker} Ghost`); // sold with no stock: a negative-stock flag
  const low = await mkProduct(`${marker} Low`, 10);
  s.ids.product = rice.id;
  s.ids.unit = rice.unit;
  s.ids.product2 = milk.id;
  s.ids.ghost = ghost.id;

  s.ids.supplier = randomUUID();
  ok(
    await req('PUT', `/suppliers/${s.ids.supplier}`, s.owner, {
      name: `${marker} Supplier`,
      phone: '+2348000000000',
      leadTimeDays: 2,
    }),
    204,
  );
  s.ids.po = randomUUID();
  ok(
    await req('PUT', `/purchase-orders/${s.ids.po}`, s.owner, {
      supplierId: s.ids.supplier,
      status: 'draft',
      lines: [{ productId: rice.id, unitId: rice.unit, qty: 5, expectedCostPerUnitMinor: 120 }],
    }),
    204,
  );

  const batchOf = (qty: number, cost: number, extra: Record<string, unknown> = {}) => ({
    batchId: randomUUID(),
    unitId: rice.unit,
    qty,
    qtyBase: qty,
    totalCostMinor: cost,
    ...extra,
  });
  const riceIn = event('stock_in', rice, 120, batchOf(20, 2000, { supplierId: s.ids.supplier }));
  s.ids.batch = (riceIn.payload as { batchId: string }).batchId;
  const expiredPayload = {
    batchId: randomUUID(),
    unitId: milk.unit,
    qty: 3,
    qtyBase: 3,
    totalCostMinor: 300,
    expiryDate: '2020-01-01',
  };
  s.ids.expiredBatch = expiredPayload.batchId;
  const sale = event('sale', rice, 60, {
    unitId: rice.unit,
    qty: 2,
    qtyBase: 2,
    unitPriceMinor: 500,
    totalMinor: 1000,
  });
  s.ids.sale = sale.id;
  await push([
    riceIn,
    event('stock_in', milk, 110, expiredPayload),
    sale,
    event('spoilage', rice, 50, { unitId: rice.unit, qty: 1, qtyBase: 1, reason: 'spilled' }),
    event('adjustment', rice, 40, { qtyBaseDelta: -1, reason: 'correction' }),
    event('sale', ghost, 30, {
      unitId: ghost.unit,
      qty: 1,
      qtyBase: 1,
      unitPriceMinor: 500,
      totalMinor: 500,
    }),
    event('stock_in', low, 20, { ...batchOf(1, 100), unitId: low.unit }),
  ]);
  ok(
    await req(
      'POST',
      `/stock/${milk.id}/batches/${s.ids.expiredBatch}/approve-expired`,
      s.owner,
      {},
    ),
    200,
    201,
    204,
  );
  const conflicts = (await req('GET', '/sync/conflicts?status=open', s.owner)).json<
    { id: string }[]
  >();
  s.ids.conflict = conflicts[0]?.id ?? randomUUID();
  expect(conflicts.length, `${label}: expected a negative-stock flag`).toBeGreaterThan(0);

  await job.runOnce();
  const alerts = (await req('GET', '/alerts', s.owner)).json<{ id: string }[]>();
  s.ids.alert = alerts[0]?.id ?? randomUUID();
  expect(alerts.length, `${label}: expected a low-stock alert`).toBeGreaterThan(0);

  s.ids.deviceRecord = randomUUID();
  ok(
    await req('POST', '/audit/device-records', s.attendant, {
      id: s.ids.deviceRecord,
      businessId: s.businessId,
      action: 'outbox.discard',
      byUserId: s.attendantId,
      ofUserId: s.attendantId,
      counts: { sale: 1 },
      items: [{ kind: 'sale', id: s.ids.sale, productId: rice.id, qty: 1 }],
    }),
    204,
  );

  const sub = await req('POST', '/push/subscriptions', s.attendant, {
    endpoint: `https://push.example.test/${marker}-${randomUUID()}`,
    keys: {
      p256dh: randomBytes(65).toString('base64url'),
      auth: randomBytes(16).toString('base64url'),
    },
  });
  ok(sub, 201);
  s.ids.sub = sub.json<{ id: string }>().id;

  const invite = await req('POST', '/staff/invites', s.owner, { role: 'attendant' });
  ok(invite, 201);
  s.ids.invite = invite.json<{ id: string }>().id;
  ok(await req('POST', `/staff/${s.attendantId}/reset-code`, s.owner), 201);

  const countBody = () => ({
    id: randomUUID(),
    businessId: s.businessId,
    countedByUserId: s.attendantId,
    deviceId: 'phone-1',
    scope: 'partial',
    label: `${marker} shelf`,
    startedAt: ago(15),
    submittedAt: ago(10),
    lines: [
      {
        productId: rice.id,
        unitId: rice.unit,
        countedQty: '3',
        countedBase: '3',
        expectedBase: '0',
        countedAt: ago(12),
      },
    ],
  });
  const awaiting = countBody();
  ok(await req('POST', '/stock/counts', s.attendant, awaiting), 200);
  s.ids.countAwaiting = awaiting.id;
  const confirmed = countBody();
  ok(await req('POST', '/stock/counts', s.attendant, confirmed), 200);
  ok(
    await req('POST', `/stock/counts/${confirmed.id}/confirm`, s.owner, {
      acknowledgeChangesSinceCount: true,
    }),
    200,
  );
  s.ids.countConfirmed = confirmed.id;

  s.needles = [
    marker,
    s.businessId,
    s.ownerId,
    s.managerId,
    s.attendantId,
    ...Object.values(s.ids),
  ];
  return s;
}

/** every real route, and how the sweep treats it */
function plan(b: Shop): Record<string, Spec> {
  const i = b.ids;
  const from = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const range = `from=${from}&to=${to}`;
  const pub = (why: string): Spec => ({ cls: 'public', why });
  // Platform Operator routes: no business data at all (invitations are global); see operator-api.test.ts
  const op = (why: string): Spec => ({ cls: 'operator', why });
  const own = (url: string, why: string, body?: unknown): Spec => ({
    cls: 'own-only',
    why,
    url,
    ...(body === undefined ? {} : { body }),
  });
  const list = (url: string): Spec => ({ cls: 'list', url });
  const byId = (url: string): Spec => ({ cls: 'by-id', url });
  const write = (url: string, body?: unknown): Spec => ({
    cls: 'write',
    url,
    ...(body === undefined ? {} : { body }),
  });
  return {
    'GET /health': pub('liveness, no tenant data'),
    'GET /ready': pub('readiness, no tenant data'),
    'POST /auth/login': pub('credentials in, own session out'),
    'POST /auth/refresh': pub('own refresh token'),
    'POST /auth/logout': pub('own refresh token'),
    'POST /auth/register': pub('creates a new business'),
    'POST /platform/operator/auth/login': pub('operator sign-in; no business data'),
    'GET /platform/operator/me': op('operator session; no business data'),
    'POST /platform/operator/auth/password/change': op('operator session; no business data'),
    'POST /platform/operator/auth/mfa/enrol': op('operator session; no business data'),
    'POST /platform/operator/auth/mfa/enrol/confirm': op('operator session; no business data'),
    'POST /platform/operator/auth/mfa/verify': op('operator session; no business data'),
    'POST /platform/operator/auth/logout': op('operator session; no business data'),
    'POST /platform/operator/auth/sessions/revoke-all': op('operator session; no business data'),
    'POST /platform/operator/registration-invites': op('operator session; global invitations'),
    'GET /platform/operator/registration-invites': op('operator session; global invitations'),
    'GET /platform/operator/registration-invites/:id': op('operator session; global invitations'),
    'POST /platform/operator/registration-invites/:id/revoke': op(
      'operator session; global invitations',
    ),
    'POST /auth/accept-invite': pub('a code identifies the business'),
    'POST /auth/reset-password': pub('a code identifies the user'),
    'POST /auth/google': pub('a verified Google email identifies the user'),
    'POST /auth/google/register': pub('creates its own business'),
    'POST /auth/change-password': own('/auth/change-password', 'acts on the caller only', {
      currentPassword: 'x',
      newPassword: 'y',
    }),
    'GET /me': own('/me', 'the caller only'),
    'GET /catalogue/templates': own(
      '/catalogue/templates',
      'shared reference data, no tenant rows',
    ),

    'GET /staff': list('/staff'),
    'GET /staff/invites': list('/staff/invites'),
    'GET /sync/pull': list('/sync/pull'),
    'GET /sync/conflicts': list('/sync/conflicts'),
    'GET /stock': list('/stock'),
    'GET /stock/counts': list('/stock/counts'),
    'GET /suppliers/cost-history': list('/suppliers/cost-history'),
    'GET /products': list('/products'),
    'GET /catalogue': list('/catalogue'),
    'GET /categories': list('/categories'),
    'GET /alerts': list('/alerts'),
    'GET /audit': list('/audit'),
    'GET /reports/summary': list(`/reports/summary?${range}`),
    'GET /reports/sales': list(`/reports/sales?${range}`),
    'GET /reports/margin': list(`/reports/margin?${range}`),
    'GET /reports/stock-value': list('/reports/stock-value'),
    'GET /reports/movers': list(`/reports/movers?${range}`),
    'GET /reports/waste': list(`/reports/waste?${range}`),
    'GET /reports/weekly': list('/reports/weekly'),
    'GET /reports/export.csv': list(`/reports/export.csv?kind=sales&${range}`),

    'GET /audit/device-records/:recordId': byId(`/audit/device-records/${i.deviceRecord}`),
    'GET /products/:id': byId(`/products/${i.product}`),
    'GET /products/:id/units': byId(`/products/${i.product}/units`),
    'GET /products/:id/convert': byId(
      `/products/${i.product}/convert?qty=1&from=${i.unit}&to=${i.unit}`,
    ),
    'GET /products/:id/photo': byId(`/products/${i.product}/photo`),
    'GET /stock/:productId/batches': byId(`/stock/${i.product}/batches`),
    'GET /stock/:productId/movements': byId(`/stock/${i.product}/movements`),
    'GET /stock/counts/:id': byId(`/stock/counts/${i.countAwaiting}`),
    'GET /stock/counts/:sessionId/variance': byId(`/stock/counts/${i.countConfirmed}/variance`),

    'POST /sync/events': write('/sync/events', {
      events: [
        {
          id: randomUUID(),
          type: 'sale',
          productId: i.product,
          occurredAt: ago(5),
          payload: { unitId: i.unit, qty: 1, qtyBase: 1, unitPriceMinor: 1, totalMinor: 1 },
        },
      ],
    }),
    'PATCH /staff/:id': write(`/staff/${b.attendantId}`, { displayName: 'taken over' }),
    'POST /staff/:id/reset-code': write(`/staff/${b.attendantId}/reset-code`),
    'POST /staff': write('/staff', {
      role: 'attendant',
      displayName: 'Intruder',
      email: 'intruder@example.test',
      temporaryPassword: 'a long temporary password 9',
      businessId: b.businessId,
    }),
    'POST /staff/invites': write('/staff/invites', { role: 'manager', businessId: b.businessId }),
    'DELETE /staff/invites/:id': write(`/staff/invites/${i.invite}`),
    'POST /stock/:productId/batches/:batchId/approve-expired': write(
      `/stock/${i.product2}/batches/${i.expiredBatch}/approve-expired`,
      {},
    ),
    'POST /stock/counts': write('/stock/counts', {
      id: randomUUID(),
      businessId: b.businessId,
      countedByUserId: b.attendantId,
      deviceId: 'phone-1',
      scope: 'partial',
      startedAt: ago(15),
      submittedAt: ago(10),
      lines: [
        {
          productId: i.product,
          unitId: i.unit,
          countedQty: '1',
          countedBase: '1',
          expectedBase: '0',
          countedAt: ago(12),
        },
      ],
    }),
    'POST /stock/counts/:id/confirm': write(`/stock/counts/${i.countAwaiting}/confirm`, {}),
    'POST /stock/counts/:id/return': write(`/stock/counts/${i.countAwaiting}/return`, {
      reason: 'x',
    }),
    'POST /sync/conflicts/:id/resolve': write(`/sync/conflicts/${i.conflict}/resolve`, {
      action: 'accept',
    }),
    'POST /products': write('/products', {
      id: i.product,
      name: 'overwrite',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        {
          id: i.unit,
          name: 'kg',
          factor: 1,
          isBase: true,
          isDefaultSale: true,
          allowFraction: true,
        },
      ],
    }),
    'POST /products/bulk': write('/products/bulk', {
      products: [
        {
          id: i.product,
          name: 'overwrite in bulk',
          category: '',
          reorderLevelBase: 0,
          isFavourite: false,
          units: [
            {
              id: i.unit,
              name: 'kg',
              factor: 1,
              isBase: true,
              isDefaultSale: true,
              allowFraction: true,
            },
          ],
        },
      ],
    }),
    'POST /audit/device-records': write('/audit/device-records', {
      id: '9b2f6f0e-6d3c-4d8e-9a7b-0f3b6f1c2a11',
      at: new Date().toISOString(),
      deviceId: 'phone-1',
      businessId: b.businessId,
      action: 'outbox.discard',
      byUserId: b.ownerId,
      ofUserId: b.attendantId,
      counts: { sale: 1 },
      items: [],
    }),
    'PATCH /products/:id': write(`/products/${i.product}`, { name: 'renamed by A' }),
    'DELETE /products/:id': write(`/products/${i.product}`),
    'PUT /products/:id/units': write(`/products/${i.product}/units`, [
      { id: i.unit, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
    ]),
    'PUT /suppliers/:id': write(`/suppliers/${i.supplier}`, { name: 'overwrite', leadTimeDays: 9 }),
    'PUT /purchase-orders/:id': write(`/purchase-orders/${i.po}`, {
      supplierId: i.supplier,
      status: 'draft',
      lines: [],
    }),
    'PUT /products/:id/photo': write(`/products/${i.product}/photo`),
    'DELETE /products/:id/photo': write(`/products/${i.product}/photo`),
    'POST /products/from-catalogue': write('/products/from-catalogue', {}),
    'POST /products/:id/restore': write(`/products/${i.product}/restore`),
    'POST /categories': write('/categories', { name: 'A category' }),
    'PATCH /categories/:id': write(`/categories/${i.category}`, { name: 'renamed by A' }),
    'DELETE /categories/:id': write(`/categories/${i.category}`),
    'PATCH /alerts/:id': write(`/alerts/${i.alert}`, { status: 'dismissed' }),
    'POST /push/subscriptions': write('/push/subscriptions', {}),
    'DELETE /push/subscriptions/:id': write(`/push/subscriptions/${i.sub}`),
  };
}

// ----- database helpers -----------------------------------------------------------------------

async function tenantTables(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'business_id'
        AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`,
  );
  return r.rows.map((x) => x.table_name);
}

/** one digest per tenant table for a business, read as the schema owner under that business */
async function digest(businessId: string): Promise<Record<string, string>> {
  const c = await api.db.ownerClient();
  try {
    const out: Record<string, string> = {};
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
    for (const t of await tenantTables(c)) {
      const r = await c.query<{ d: string }>(
        `SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS d
           FROM "${t}" x WHERE business_id = $1`,
        [businessId],
      );
      out[t] = r.rows[0]?.d ?? '';
    }
    await c.query('COMMIT');
    return out;
  } finally {
    await c.end();
  }
}

// ----- the sweep ------------------------------------------------------------------------------

let A: Shop;
let B: Shop;
beforeAll(async () => {
  A = await seed('A', { currency: 'NGN', timezone: 'Africa/Lagos' });
  B = await seed('B', { currency: 'GBP', timezone: 'Europe/London' });
}, 120_000);

const roles = (s: Shop) =>
  [
    ['owner', s.owner],
    ['manager', s.manager],
    ['attendant', s.attendant],
  ] as const;

const leaks = (body: string, other: Shop): string[] =>
  other.needles.filter((x) => body.toLowerCase().includes(x.toLowerCase()));

describe('route classification is complete', () => {
  it('every route the application registers is classified, and nothing stale is listed', () => {
    const real = discoverRoutes(api.app)
      .filter((r) => !r.path.startsWith('/probe'))
      .map((r) => r.key)
      .sort();
    const planned = Object.keys(plan(B)).sort();
    expect(
      real.filter((k) => !planned.includes(k)),
      'unclassified routes',
    ).toEqual([]);
    expect(
      planned.filter((k) => !real.includes(k)),
      'classified but not registered',
    ).toEqual([]);
    expect(real.length).toBeGreaterThan(60);
  });

  it('public routes are exactly those the access rules declare public', () => {
    const declaredPublic = discoverRoutes(api.app)
      .filter((r) => r.access?.kind === 'public')
      .map((r) => r.key)
      .sort();
    const classed = Object.entries(plan(B))
      .filter(([, s]) => s.cls === 'public')
      .map(([k]) => k)
      .sort();
    expect(classed).toEqual(declaredPublic);
  });
});

describe('the two businesses really have data (so "sees nothing" is meaningful)', () => {
  it.each([
    ['A', () => A],
    ['B', () => B],
  ])('business %s has rows in many tables', async (_n, get) => {
    const d = await digest(get().businessId);
    const filled = Object.entries(d).filter(([, v]) => !v.startsWith('0:'));
    expect(filled.length).toBeGreaterThanOrEqual(15);
    // and as its own owner it can read its own marker back
    const products = await req('GET', '/products', get().owner);
    expect(products.body).toContain(get().marker);
  });
});

describe('lists and reports show a business only its own data', () => {
  for (const [from, to] of [
    ['A', 'B'],
    ['B', 'A'],
  ] as const) {
    it(`${from}'s Owner, Manager and Attendant see nothing of ${to}`, async () => {
      const me = from === 'A' ? A : B;
      const other = from === 'A' ? B : A;
      expect(to).toBe(other.label);
      const checked: string[] = [];
      for (const [role, token] of roles(me)) {
        for (const [key, spec] of Object.entries(plan(me))) {
          if (spec.cls !== 'list' || spec.url === undefined) continue;
          const res = await req('GET', spec.url, token);
          expect(res.statusCode, `${role} ${key}: ${res.body.slice(0, 200)}`).toBeLessThan(500);
          expect(leaks(res.body, other), `${role} ${key} leaked`).toEqual([]);
          checked.push(`${role} ${key}`);
        }
      }
      expect(checked.length).toBe(3 * 20);
    });
  }

  it('the owner of each business does see its own marker on the routes that carry names', async () => {
    for (const s of [A, B]) {
      for (const url of ['/products', '/staff', '/categories', '/sync/pull']) {
        const res = await req('GET', url, s.owner);
        expect(res.body, url).toContain(s.marker);
      }
    }
  });
});

describe("another business's ids are refused on every route that takes an id", () => {
  for (const [from, to] of [
    ['A', 'B'],
    ['B', 'A'],
  ] as const) {
    it(`${from}'s three roles cannot read ${to}'s records by id`, async () => {
      const attacker = from === 'A' ? A : B;
      const victim = to === 'A' ? A : B;
      let probed = 0;
      for (const [role, token] of roles(attacker)) {
        for (const [key, spec] of Object.entries(plan(victim))) {
          if (spec.cls !== 'by-id' || spec.url === undefined) continue;
          const res = await req('GET', spec.url, token);
          expect(res.statusCode, `${role} ${key}: ${res.body.slice(0, 200)}`).not.toBe(200);
          expect(res.statusCode, `${role} ${key}`).toBeLessThan(500);
          expect(leaks(res.body, victim), `${role} ${key} leaked`).toEqual([]);
          probed += 1;
        }
      }
      expect(probed).toBe(3 * 9);
    });
  }
});

/**
 * Upserts by client-supplied id that name another business's row (F-1, fixed): 404 for an Owner or
 * Manager, 403 for an Attendant (the access rule answers first).
 */
const CROSS_TENANT_UPSERT = new Set(['PUT /suppliers/:id', 'PUT /purchase-orders/:id']);

describe('writes aimed at another business change nothing there', () => {
  for (const [from, to] of [
    ['A', 'B'],
    ['B', 'A'],
  ] as const) {
    it(`every write route called by ${from} with ${to}'s ids leaves ${to}'s rows byte-for-byte unchanged`, async () => {
      const attacker = from === 'A' ? A : B;
      const victim = to === 'A' ? A : B;
      const before = await digest(victim.businessId);
      const outcomes: string[] = [];
      for (const [role, token] of roles(attacker)) {
        for (const [key, spec] of Object.entries(plan(victim))) {
          if (spec.cls !== 'write' || spec.url === undefined) continue;
          const [method] = key.split(' ') as ['POST' | 'PUT' | 'PATCH' | 'DELETE'];
          const res = await req(method, spec.url, token, spec.body);
          if (CROSS_TENANT_UPSERT.has(key)) {
            expect(res.statusCode, `${role} ${key}`).toBe(role === 'attendant' ? 403 : 404);
          } else {
            expect(res.statusCode, `${role} ${key}: ${res.body.slice(0, 200)}`).toBeLessThan(500);
          }
          expect(leaks(res.body, victim), `${role} ${key} leaked`).toEqual([]);
          outcomes.push(`${role} ${key} -> ${res.statusCode}`);
        }
      }
      expect(outcomes.length).toBe(
        3 * Object.values(plan(victim)).filter((x) => x.cls === 'write').length,
      );
      expect(outcomes.length).toBe(3 * 29); // a new write route must be added to the plan
      const after = await digest(victim.businessId);
      const changed = Object.keys(before).filter((t) => before[t] !== after[t]);
      expect(changed, `tables of ${to} that changed:\n${outcomes.join('\n')}`).toEqual([]);
    });
  }
});

describe('the database role itself enforces the boundary, in every tenant table', () => {
  it('the application role is not a superuser and does not bypass row-level security', async () => {
    const c = new pg.Client({ connectionString: api.db.appUrl });
    await c.connect();
    try {
      const r = await c.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
      );
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    } finally {
      await c.end();
    }
  });

  it("as business A the runtime role sees, updates and deletes none of B's rows in any table with a business_id column", async () => {
    const owner = await api.db.ownerClient();
    let tables: string[];
    try {
      tables = await tenantTables(owner);
    } finally {
      await owner.end();
    }
    expect(tables.length).toBeGreaterThanOrEqual(25);
    const before = await digest(B.businessId);
    const c = new pg.Client({ connectionString: api.db.appUrl });
    await c.connect();
    const sawOwn: string[] = [];
    try {
      for (const t of tables) {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.business_id', $1, true)`, [A.businessId]);
        await c.query('SAVEPOINT r');
        try {
          const foreign = await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM "${t}" WHERE business_id <> $1`,
            [A.businessId],
          );
          expect(foreign.rows[0]?.n, `${t}: foreign rows visible`).toBe(0);
          const mine = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t}"`);
          if ((mine.rows[0]?.n ?? 0) > 0) sawOwn.push(t);
        } catch (e) {
          // a table the runtime role may not read at all (e.g. login_identity, reached only through
          // a SECURITY DEFINER function) is a refusal too
          expect((e as { code?: string }).code, `${t}: ${(e as Error).message}`).toBe('42501');
          await c.query('ROLLBACK TO SAVEPOINT r');
        }
        // an attack on B's rows through the runtime role: no row is touched (or the privilege is
        // missing, which is also a refusal)
        for (const stmt of [
          `DELETE FROM "${t}" WHERE business_id = $1`,
          `UPDATE "${t}" SET business_id = business_id WHERE business_id = $1`,
        ]) {
          await c.query('SAVEPOINT s');
          try {
            const r = await c.query(stmt, [B.businessId]);
            expect(r.rowCount, `${t}: ${stmt.split(' ')[0]} touched B's rows`).toBe(0);
          } catch (e) {
            expect((e as { code?: string }).code, `${t}: ${(e as Error).message}`).toMatch(
              /^(42501|23|P0001)/, // no privilege, or an append-only trigger refusing
            );
            await c.query('ROLLBACK TO SAVEPOINT s');
          }
        }
        await c.query('ROLLBACK');
      }
    } finally {
      await c.end();
    }
    expect(sawOwn.length, 'the check was not vacuous').toBeGreaterThanOrEqual(15);
    expect(await digest(B.businessId)).toEqual(before);
  });

  it('with no business set, the runtime role sees no tenant row at all', async () => {
    const owner = await api.db.ownerClient();
    let tables: string[];
    try {
      tables = await tenantTables(owner);
    } finally {
      await owner.end();
    }
    const c = new pg.Client({ connectionString: api.db.appUrl });
    await c.connect();
    try {
      for (const t of tables) {
        await c.query('BEGIN');
        let count: number | undefined;
        try {
          count = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${t}"`)).rows[0]
            ?.n;
        } catch {
          count = 0; // an error (unset setting) is a refusal too
        }
        await c.query('ROLLBACK');
        expect(count, `${t}: rows visible with no business set`).toBe(0);
      }
    } finally {
      await c.end();
    }
  });
});
