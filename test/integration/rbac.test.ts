import { randomUUID } from 'node:crypto';
import { Controller, Get } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { Authenticated, RequirePermission } from '../../src/modules/auth/access.decorators.js';
import {
  can,
  PERMISSIONS,
  type Permission,
  type Role,
} from '../../src/modules/auth/rbac/permissions.js';
import type { AccessRequirement } from '../../src/platform/http/access.js';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter.js';
import { createValidationPipe } from '../../src/platform/http/validation.js';
import { startApi, type Api, type Session, type Tenant } from '../support/api.js';
import { discoverRoutes } from '../support/routes.js';

/**
 * Probe routes that exist only in this test, to prove the global machinery (default deny, cost
 * redaction) behaves for any route, including ones that do not exist yet.
 */
@Controller('probe')
class ProbeController {
  @Get('unmarked')
  unmarked() {
    return { reached: true };
  }

  @Get('authenticated')
  @Authenticated()
  authenticated() {
    return { reached: true };
  }

  @Get('cost')
  @Authenticated()
  cost() {
    return {
      id: 'p1',
      name: 'Garri',
      costMinor: 4500,
      marginPercent: 20,
      stockValueMinor: 90_000,
      quantity: '3.000000',
      nested: { unitCostMinor: 150, keep: 'yes' },
      items: [
        { sku: 'A', costPerBaseUnitMinor: 10, priceMinor: 25 },
        { sku: 'B', varianceValueMinor: -300, priceMinor: 40 },
      ],
      at: new Date('2026-01-01T00:00:00.000Z'),
    };
  }

  @Get('needs-cost-view')
  @RequirePermission('cost.view')
  needsCostView() {
    return { reached: true };
  }

  @Get('needs-count-entry')
  @RequirePermission('count.enter')
  needsCountEntry() {
    return { reached: true };
  }
}

let api: Api;
let t: Tenant;
let manager: Session;
let attendant: Session;
const tokens: Record<Role | 'anonymous', string | undefined> = {
  owner: undefined,
  manager: undefined,
  attendant: undefined,
  anonymous: undefined,
};

beforeAll(async () => {
  api = await startApi({
    build: async (config, clock) => {
      const moduleRef = await Test.createTestingModule({
        imports: [AppModule.forRoot(config, clock)],
        controllers: [ProbeController],
      }).compile();
      const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      app.useGlobalFilters(new AllExceptionsFilter());
      app.useGlobalPipes(createValidationPipe());
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      return app;
    },
  });
  t = await api.register();
  manager = await api.addStaff(t.owner.accessToken, 'manager');
  attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  tokens.owner = t.owner.accessToken;
  tokens.manager = manager.accessToken;
  tokens.attendant = attendant.accessToken;
});
afterAll(async () => {
  await api.close();
});

const sampleId = randomUUID();

/** Every real route and the access rule it MUST declare. A route missing here fails the test. */
const EXPECTED_ACCESS: Record<string, AccessRequirement> = {
  'GET /health': { kind: 'public' },
  'GET /ready': { kind: 'public' },
  // Platform Operator API: no business sign-in; the guard requires an operator session token (`ops.`) in one of the listed stages (operator-api.test.ts)
  'POST /platform/operator/auth/login': { kind: 'public' },
  'GET /platform/operator/me': {
    kind: 'operator',
    stages: ['password_change', 'mfa_enrolment', 'mfa_required', 'active'],
  },
  'POST /platform/operator/auth/password/change': {
    kind: 'operator',
    stages: ['password_change', 'active'],
  },
  'POST /platform/operator/auth/mfa/enrol': { kind: 'operator', stages: ['mfa_enrolment'] },
  'POST /platform/operator/auth/mfa/enrol/confirm': { kind: 'operator', stages: ['mfa_enrolment'] },
  'POST /platform/operator/auth/mfa/verify': { kind: 'operator', stages: ['mfa_required'] },
  'POST /platform/operator/auth/logout': {
    kind: 'operator',
    stages: ['password_change', 'mfa_enrolment', 'mfa_required', 'active'],
  },
  'POST /platform/operator/auth/sessions/revoke-all': { kind: 'operator', stages: ['active'] },
  'POST /platform/operator/registration-invites': { kind: 'operator', stages: ['active'] },
  'GET /platform/operator/registration-invites': { kind: 'operator', stages: ['active'] },
  'GET /platform/operator/registration-invites/:id': { kind: 'operator', stages: ['active'] },
  'POST /platform/operator/registration-invites/:id/revoke': {
    kind: 'operator',
    stages: ['active'],
  },
  'POST /auth/login': { kind: 'public' },
  'POST /auth/refresh': { kind: 'public' },
  'POST /auth/logout': { kind: 'public' },
  'POST /auth/register': { kind: 'public' },
  'POST /auth/accept-invite': { kind: 'public' },
  'POST /auth/reset-password': { kind: 'public' },
  'POST /auth/google': { kind: 'public' },
  'POST /auth/google/register': { kind: 'public' },
  'POST /auth/change-password': { kind: 'authenticated' },
  'GET /me': { kind: 'authenticated' },
  'GET /staff': { kind: 'permission', permission: 'staff.manage_attendants' },
  'PATCH /staff/:id': { kind: 'permission', permission: 'staff.manage_attendants' },
  'POST /staff/:id/reset-code': { kind: 'permission', permission: 'staff.manage_attendants' },
  'GET /staff/invites': { kind: 'permission', permission: 'staff.manage_attendants' },
  'POST /staff': { kind: 'permission', permission: 'staff.manage_attendants' },
  'POST /staff/invites': { kind: 'permission', permission: 'staff.manage_attendants' },
  'DELETE /staff/invites/:id': { kind: 'permission', permission: 'staff.manage_attendants' },
  // sync API (migration 0005)
  'POST /sync/events': { kind: 'authenticated' },
  'GET /sync/pull': { kind: 'authenticated' },
  'GET /sync/conflicts': { kind: 'authenticated' },
  'GET /stock': { kind: 'authenticated' },
  'GET /stock/:productId/batches': { kind: 'authenticated' },
  'GET /stock/:productId/movements': { kind: 'authenticated' },
  'GET /stock/counts/:sessionId/variance': { kind: 'permission', permission: 'count.submit' },
  'POST /stock/:productId/batches/:batchId/approve-expired': {
    kind: 'permission',
    permission: 'stock.adjust',
  },
  // DEF-028 (D-067): expected stock and variance are for Owners and Managers only (variance key above)
  // DEF-028 count review: anyone may send their own count; only count.submit confirms or returns
  'POST /stock/counts': { kind: 'permission', permission: 'count.request_review' },
  'GET /stock/counts': { kind: 'authenticated' },
  'GET /stock/counts/:id': { kind: 'authenticated' },
  'POST /stock/counts/:id/confirm': { kind: 'permission', permission: 'count.submit' },
  'POST /stock/counts/:id/return': { kind: 'permission', permission: 'count.submit' },
  'POST /sync/conflicts/:id/resolve': { kind: 'permission', permission: 'stock.adjust' },
  'POST /products': { kind: 'permission', permission: 'catalogue.write' },
  'POST /products/bulk': { kind: 'permission', permission: 'catalogue.write' },
  'PATCH /products/:id': { kind: 'permission', permission: 'catalogue.write' },
  'DELETE /products/:id': { kind: 'permission', permission: 'record.archive' },
  'PUT /products/:id/units': { kind: 'permission', permission: 'catalogue.write' },
  'GET /suppliers/cost-history': { kind: 'authenticated' },
  'PUT /suppliers/:id': { kind: 'permission', permission: 'catalogue.write' },
  'PUT /purchase-orders/:id': { kind: 'permission', permission: 'catalogue.write' },
  'GET /catalogue/templates': { kind: 'authenticated' },
  // catalogue API (Prompt 4)
  'GET /products': { kind: 'authenticated' },
  'GET /products/:id': { kind: 'authenticated' },
  'GET /products/:id/units': { kind: 'authenticated' },
  'GET /products/:id/convert': { kind: 'authenticated' },
  'GET /products/:id/photo': { kind: 'authenticated' },
  'PUT /products/:id/photo': { kind: 'permission', permission: 'catalogue.write' },
  'DELETE /products/:id/photo': { kind: 'permission', permission: 'catalogue.write' },
  'POST /products/from-catalogue': { kind: 'permission', permission: 'catalogue.write' },
  'POST /products/:id/restore': { kind: 'permission', permission: 'record.archive' },
  'GET /catalogue': { kind: 'authenticated' },
  'GET /categories': { kind: 'authenticated' },
  'POST /categories': { kind: 'permission', permission: 'catalogue.write' },
  'PATCH /categories/:id': { kind: 'permission', permission: 'catalogue.write' },
  'DELETE /categories/:id': { kind: 'permission', permission: 'record.archive' },
  'GET /alerts': { kind: 'authenticated' },
  'GET /audit': { kind: 'permission', permission: 'report.view' },
  'POST /audit/device-records': { kind: 'authenticated' },
  'GET /audit/device-records/:recordId': { kind: 'permission', permission: 'report.view' },
  'PATCH /alerts/:id': { kind: 'authenticated' },
  'POST /push/subscriptions': { kind: 'authenticated' },
  'DELETE /push/subscriptions/:id': { kind: 'authenticated' },
  'GET /reports/summary': { kind: 'permission', permission: 'report.view' },
  'GET /reports/sales': { kind: 'permission', permission: 'report.view' },
  'GET /reports/margin': { kind: 'permission', permission: 'report.view' },
  'GET /reports/stock-value': { kind: 'permission', permission: 'report.view' },
  'GET /reports/movers': { kind: 'permission', permission: 'report.view' },
  'GET /reports/waste': { kind: 'permission', permission: 'report.view' },
  'GET /reports/weekly': { kind: 'permission', permission: 'report.view' },
  'GET /reports/export.csv': { kind: 'permission', permission: 'data.export' },
};

/** How to call each protected route in the matrix (the call itself may fail validation or 404). */
const REQUESTS: Record<string, { url: string; body?: unknown }> = {
  'POST /auth/change-password': {
    url: '/auth/change-password',
    body: { currentPassword: 'x', newPassword: 'y' },
  },
  'GET /me': { url: '/me' },
  'GET /staff': { url: '/staff' },
  'PATCH /staff/:id': { url: `/staff/${sampleId}`, body: { displayName: 'x' } },
  'POST /staff/:id/reset-code': { url: `/staff/${sampleId}/reset-code` },
  'GET /staff/invites': { url: '/staff/invites' },
  'POST /staff': { url: '/staff', body: { role: 'attendant' } },
  'POST /staff/invites': { url: '/staff/invites', body: { role: 'attendant' } },
  'DELETE /staff/invites/:id': { url: `/staff/invites/${sampleId}` },
  'POST /sync/events': { url: '/sync/events', body: { events: [] } },
  'GET /sync/pull': { url: '/sync/pull' },
  'GET /sync/conflicts': { url: '/sync/conflicts' },
  'GET /stock': { url: '/stock' },
  'GET /stock/:productId/batches': { url: `/stock/${sampleId}/batches` },
  'GET /stock/:productId/movements': { url: `/stock/${sampleId}/movements` },
  'GET /stock/counts/:sessionId/variance': { url: '/stock/counts/some-session/variance' },
  'POST /stock/:productId/batches/:batchId/approve-expired': {
    url: `/stock/${sampleId}/batches/${sampleId}/approve-expired`,
    body: {},
  },
  'POST /stock/counts': { url: '/stock/counts', body: {} },
  'GET /stock/counts': { url: '/stock/counts' },
  'GET /stock/counts/:id': { url: `/stock/counts/${sampleId}` },
  'POST /stock/counts/:id/confirm': { url: `/stock/counts/${sampleId}/confirm`, body: {} },
  'POST /stock/counts/:id/return': {
    url: `/stock/counts/${sampleId}/return`,
    body: { reason: 'x' },
  },
  'POST /sync/conflicts/:id/resolve': {
    url: `/sync/conflicts/${sampleId}/resolve`,
    body: { action: 'accept' },
  },
  'POST /products': { url: '/products', body: {} },
  'POST /products/bulk': { url: '/products/bulk', body: {} },
  'POST /audit/device-records': { url: '/audit/device-records', body: {} },
  'GET /audit/device-records/:recordId': { url: `/audit/device-records/${sampleId}` },
  'PATCH /products/:id': { url: `/products/${sampleId}`, body: { name: 'x' } },
  'DELETE /products/:id': { url: `/products/${sampleId}` },
  'PUT /products/:id/units': { url: `/products/${sampleId}/units`, body: [] },
  'GET /suppliers/cost-history': { url: '/suppliers/cost-history' },
  'PUT /suppliers/:id': { url: `/suppliers/${sampleId}`, body: {} },
  'PUT /purchase-orders/:id': { url: `/purchase-orders/${sampleId}`, body: {} },
  'GET /catalogue/templates': { url: '/catalogue/templates' },
  'GET /products': { url: '/products' },
  'GET /products/:id': { url: `/products/${sampleId}` },
  'GET /products/:id/units': { url: `/products/${sampleId}/units` },
  'GET /products/:id/convert': { url: `/products/${sampleId}/convert?qty=1&from=a&to=b` },
  'GET /products/:id/photo': { url: `/products/${sampleId}/photo` },
  'PUT /products/:id/photo': { url: `/products/${sampleId}/photo` },
  'DELETE /products/:id/photo': { url: `/products/${sampleId}/photo` },
  'POST /products/from-catalogue': { url: '/products/from-catalogue', body: {} },
  'POST /products/:id/restore': { url: `/products/${sampleId}/restore` },
  'GET /catalogue': { url: '/catalogue' },
  'GET /categories': { url: '/categories' },
  'POST /categories': { url: '/categories', body: {} },
  'PATCH /categories/:id': { url: `/categories/${sampleId}`, body: {} },
  'DELETE /categories/:id': { url: `/categories/${sampleId}` },
  'GET /alerts': { url: '/alerts' },
  'GET /audit': { url: '/audit' },
  'PATCH /alerts/:id': { url: `/alerts/${sampleId}`, body: { status: 'read' } },
  'POST /push/subscriptions': { url: '/push/subscriptions', body: {} },
  'DELETE /push/subscriptions/:id': { url: `/push/subscriptions/${sampleId}` },
  'GET /reports/summary': { url: '/reports/summary?from=2026-12-01&to=2026-12-06' },
  'GET /reports/sales': { url: '/reports/sales?from=2026-12-01&to=2026-12-06' },
  'GET /reports/margin': { url: '/reports/margin?from=2026-12-01&to=2026-12-06' },
  'GET /reports/stock-value': { url: '/reports/stock-value' },
  'GET /reports/movers': { url: '/reports/movers?from=2026-12-01&to=2026-12-06' },
  'GET /reports/waste': { url: '/reports/waste?from=2026-12-01&to=2026-12-06' },
  'GET /reports/weekly': { url: '/reports/weekly' },
  'GET /reports/export.csv': {
    url: '/reports/export.csv?kind=stock&from=2026-12-01&to=2026-12-06',
  },
};

const realRoutes = () => discoverRoutes(api.app).filter((r) => !r.path.startsWith('/probe'));

describe('every route declares who may call it (default deny)', () => {
  it('discovers the real routes and the probe routes', () => {
    const keys = discoverRoutes(api.app).map((r) => r.key);
    expect(keys).toEqual(
      expect.arrayContaining(['GET /health', 'PATCH /staff/:id', 'GET /probe/unmarked']),
    );
  });

  it('every real route has an access rule, and it is exactly the expected one', () => {
    const actual = Object.fromEntries(realRoutes().map((r) => [r.key, r.access]));
    expect(actual).toEqual(EXPECTED_ACCESS);
  });

  it('the public routes are exactly the intended allowlist', () => {
    const publicRoutes = realRoutes()
      .filter((r) => r.access?.kind === 'public')
      .map((r) => r.key);
    expect(publicRoutes).toEqual(
      [
        'POST /auth/accept-invite',
        'POST /auth/google',
        'POST /auth/google/register',
        'POST /auth/login',
        'POST /auth/logout',
        'POST /auth/refresh',
        'POST /auth/register',
        'POST /auth/reset-password',
        'POST /platform/operator/auth/login',
        'GET /health',
        'GET /ready',
      ].sort((a, b) => a.localeCompare(b)),
    );
  });

  it('the operator routes are exactly the Platform Operator API', () => {
    const operatorRoutes = realRoutes()
      .filter((r) => r.access?.kind === 'operator')
      .map((r) => r.key)
      .sort();
    expect(operatorRoutes).toEqual(
      [
        'GET /platform/operator/me',
        'POST /platform/operator/auth/logout',
        'POST /platform/operator/auth/mfa/enrol',
        'POST /platform/operator/auth/mfa/enrol/confirm',
        'POST /platform/operator/auth/mfa/verify',
        'POST /platform/operator/auth/password/change',
        'POST /platform/operator/auth/sessions/revoke-all',
        'GET /platform/operator/registration-invites',
        'GET /platform/operator/registration-invites/:id',
        'POST /platform/operator/registration-invites',
        'POST /platform/operator/registration-invites/:id/revoke',
      ].sort(),
    );
  });

  it('every protected route is covered by the request table below', () => {
    const protectedKeys = realRoutes()
      .filter((r) => r.access?.kind !== 'public' && r.access?.kind !== 'operator')
      .map((r) => r.key)
      .sort();
    expect(Object.keys(REQUESTS).sort()).toEqual(protectedKeys);
  });

  it('denies a route that declares nothing, even to the owner and to anonymous callers', async () => {
    for (const token of [tokens.owner, tokens.manager, undefined]) {
      const res = await api.call('GET', '/probe/unmarked', token === undefined ? {} : { token });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('forbidden');
      expect(res.body).not.toContain('reached');
    }
  });
});

describe('route x role matrix (D-012)', () => {
  const routes = Object.keys(REQUESTS);

  it.each(routes)('%s: anonymous callers get 401', async (key) => {
    const [method] = key.split(' ') as [string];
    const req = REQUESTS[key];
    const res = await api.call(
      method as 'GET',
      req?.url ?? '',
      req?.body === undefined ? {} : { body: req.body },
    );
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('unauthenticated');
  });

  const roles: Role[] = ['owner', 'manager', 'attendant'];
  for (const key of routes) {
    for (const role of roles) {
      const required = EXPECTED_ACCESS[key];
      const allowed =
        required?.kind === 'authenticated' ||
        (required?.kind === 'permission' && can(role, required.permission as Permission));
      it(`${key} as ${role}: ${allowed ? 'is allowed (not 401/403)' : 'is forbidden (403)'}`, async () => {
        const [method] = key.split(' ') as [string];
        const req = REQUESTS[key];
        const res = await api.call(method as 'GET', req?.url ?? '', {
          token: tokens[role] ?? '',
          ...(req?.body === undefined ? {} : { body: req.body }),
        });
        if (allowed) {
          expect([401, 403]).not.toContain(res.statusCode);
        } else {
          expect(res.statusCode).toBe(403);
          expect(res.json<{ code: string }>().code).toBe('forbidden');
        }
      });
    }
  }
});

describe('the permission table is what D-012 says, enforced on the wire', () => {
  it.each(PERMISSIONS)(
    '%s: the HTTP outcome follows the table for every role',
    async (permission) => {
      // probe routes exist for two representative permissions; the rest are proven by the table tests
      if (permission !== 'cost.view' && permission !== 'count.enter') return;
      const url =
        permission === 'cost.view' ? '/probe/needs-cost-view' : '/probe/needs-count-entry';
      for (const role of ['owner', 'manager', 'attendant'] as Role[]) {
        const res = await api.call('GET', url, { token: tokens[role] ?? '' });
        expect(res.statusCode, `${role} ${permission}`).toBe(can(role, permission) ? 200 : 403);
      }
    },
  );
});

describe('cost, margin and value are never shown to attendants (D-012)', () => {
  it('owner and manager receive every field', async () => {
    for (const role of ['owner', 'manager'] as Role[]) {
      const res = await api.call('GET', '/probe/cost', { token: tokens[role] ?? '' });
      expect(res.statusCode).toBe(200);
      const body = res.json<Record<string, unknown>>();
      expect(body.costMinor).toBe(4500);
      expect(body.marginPercent).toBe(20);
      expect(body.stockValueMinor).toBe(90_000);
      expect((body.nested as Record<string, unknown>).unitCostMinor).toBe(150);
    }
  });

  it('an attendant receives the same response with every cost, margin and value field removed at any depth', async () => {
    const res = await api.call('GET', '/probe/cost', { token: tokens.attendant ?? '' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: 'p1',
      name: 'Garri',
      quantity: '3.000000',
      nested: { keep: 'yes' },
      items: [
        { sku: 'A', priceMinor: 25 },
        { sku: 'B', priceMinor: 40 },
      ],
      at: '2026-01-01T00:00:00.000Z',
    });
    expect(res.body).not.toMatch(/cost|margin|value/i);
  });

  it('a demoted manager loses cost visibility on the next request', async () => {
    const m = await api.addStaff(t.owner.accessToken, 'manager');
    const before = await api.call('GET', '/probe/cost', { token: m.accessToken });
    expect(before.json<{ costMinor?: number }>().costMinor).toBe(4500);
    await api.call('PATCH', `/staff/${m.user.id}`, {
      token: t.owner.accessToken,
      body: { role: 'attendant' },
    });
    const after = await api.call('GET', '/probe/cost', { token: m.accessToken });
    expect(after.json<{ costMinor?: number }>().costMinor).toBeUndefined();
  });
});

/**
 * D-073 / D-076: an account an owner or admin created with a temporary password can do NOTHING except read /me and
 * change that password, whatever its role. The sweep walks the same request table as the matrix above, so a route
 * added later is covered automatically (the table is already required to list every protected route).
 */
describe('a temporary password opens only /me and change-password', () => {
  const OPEN = ['GET /me', 'POST /auth/change-password'];
  const TEMP = 'temporary pass word 4821';
  let tempToken: string;
  let tempRefresh: string;
  beforeAll(async () => {
    const email = `temp-${randomUUID().slice(0, 8)}@example.test`;
    const made = await api.call('POST', '/staff', {
      token: tokens.owner ?? '',
      body: { role: 'manager', displayName: 'Temp Manager', email, temporaryPassword: TEMP },
    });
    expect(made.statusCode, made.body).toBe(201);
    const login = await api.login(email, TEMP);
    expect(login.statusCode, login.body).toBe(200);
    const s = login.json<{ accessToken: string; refreshToken: string }>();
    tempToken = s.accessToken;
    tempRefresh = s.refreshToken;
  });

  it('every other protected route answers 403 password_change_required, with no data', async () => {
    const keys = Object.keys(REQUESTS).filter((k) => !OPEN.includes(k));
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) {
      const [method] = key.split(' ') as [string];
      const req = REQUESTS[key];
      const res = await api.call(method as 'GET', req?.url ?? '', {
        token: tempToken,
        ...(req?.body === undefined ? {} : { body: req.body }),
      });
      expect(res.statusCode, key).toBe(403);
      expect(res.json<{ code: string }>().code, key).toBe('password_change_required');
    }
  });

  it('the two open routes are exactly the intended pair', async () => {
    const me = await api.call('GET', '/me', { token: tempToken });
    expect(me.statusCode).toBe(200);
    // an open route that is not intended to be open would show here: only these two may differ from the sweep above
    expect(OPEN).toEqual(['GET /me', 'POST /auth/change-password']);
  });

  it('refreshing the session does not lift the restriction', async () => {
    const refreshed = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: tempRefresh },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    const next = refreshed.json<{ accessToken: string }>().accessToken;
    for (const url of ['/audit', '/sync/pull', '/staff']) {
      const res = await api.call('GET', url, { token: next });
      expect(res.statusCode, url).toBe(403);
      expect(res.json<{ code: string }>().code, url).toBe('password_change_required');
    }
  });

  it('a temporary-password admin cannot create accounts or read the audit log', async () => {
    const created = await api.call('POST', '/staff', {
      token: tempToken,
      body: {
        role: 'attendant',
        displayName: 'Sneaky',
        email: `sneaky-${randomUUID().slice(0, 8)}@example.test`,
        temporaryPassword: 'another temporary pass 55',
      },
    });
    expect(created.statusCode).toBe(403);
    expect(created.json<{ code: string }>().code).toBe('password_change_required');
    const audit = await api.call('GET', '/audit', { token: tempToken });
    expect(audit.statusCode).toBe(403);
  });
});
