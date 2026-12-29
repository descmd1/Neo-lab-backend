import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AlertsJob } from '../../src/modules/alerts/alerts.job.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';

/**
 * Prompt 9, Group 1: the audit trail must hold ids, roles, flags and counts, and no personal
 * information. For every audit action the code can write, this test fixes the set of metadata keys
 * that is allowed, triggers the action through the real API, reads the row as the schema owner,
 * and checks the keys and that no value looks like an email or phone number or equals a canary
 * (a name, email, phone or free-text value that the scenario typed in).
 *
 * It also reads the AuditAction type from the source: a new action fails this test until someone
 * adds it here (and so reviews what it records).
 */

const tag = randomBytes(4).toString('hex');
const CANARY = {
  ownerEmail: `audit.owner.${tag}@pii-canary.test`,
  ownerName: `Auditowner Surname${tag}`,
  staffEmail: `audit.staff.${tag}@pii-canary.test`,
  staffPhone: '+2348055501234',
  staffName: `Auditstaff Person${tag}`,
  renamed: `Auditrenamed Person${tag}`,
  returnReason: `audit return reason ${tag}`,
  supplierPhone: '+2348055509999',
  pushEndpoint: `https://push.pii-canary.test/audit-${tag}-${randomUUID()}`,
  approvalNote: `audit approval note ${tag}`,
};

/** allowed metadata keys per action (an action with no metadata maps to an empty list) */
const ALLOWED: Record<string, string[]> = {
  'business.registered': ['currency', 'registrationInviteId', 'openSignUp', 'via'],
  'device.changes_discarded': ['recordId', 'deviceId', 'total', 'itemCount', 'count:sale'],
  'device.discard_details_viewed': ['recordId'],
  'device.discard_details_denied': ['permission', 'role', 'resourceType', 'resourceId', 'deviceId'],
  // audit log: access and catalogue changes (ids, field names, counts, fixed reasons only)
  'auth.signed_in': ['via'],
  'auth.sign_in_failed': ['reason'],
  'auth.signed_out': [],
  'product.created': ['productId'],
  'product.updated': ['productId', 'fields'],
  'product.deleted': ['productId'],
  'product.units_replaced': ['productId', 'unitCount'],
  'catalogue.bulk_added': ['created', 'skipped'],
  'supplier.saved': ['supplierId'],
  'purchase_order.saved': ['purchaseOrderId', 'status'],
  'staff.created': ['role'],
  'invite.created': ['inviteId', 'role'],
  'invite.revoked': ['inviteId', 'role'],
  'invite.accepted': ['inviteId', 'role'],
  'staff.updated': ['fromRole', 'toRole', 'fromStatus', 'toStatus', 'renamed'],
  'staff.reset_code_issued': [],
  'staff.action_denied': ['operation', 'reason', 'actorRole', 'attemptedRole'],
  privilege_escalation_denied: ['operation', 'reason', 'actorRole', 'attemptedRole'],
  'password.changed': [],
  'password.reset_completed': [],
  'session.refresh_reuse_detected': ['sessionId'],
  'sync.idempotency_conflict': ['eventId', 'eventType', 'deviceId'],
  'sync.void_denied': ['eventId', 'saleEventId', 'deviceId', 'reason'],
  'sync.conflict_resolved': ['conflictId', 'kind', 'resolution', 'eventId'],
  'stock.expired_allocation_approved': [
    'approvalId',
    'productId',
    'batchId',
    'expiryDate',
    'qtyRemainingBase',
  ],
  'alert.read': ['alertId', 'kind', 'productId'],
  'alert.dismissed': ['alertId', 'kind', 'productId'],
  'push.subscription_registered': ['subscriptionId'],
  'push.subscription_revoked': ['subscriptionId'],
  'report.exported': ['kind', 'from', 'to'],
  'count.review_submitted': ['reviewId', 'lines', 'deviceId'],
  'count.review_confirmed': ['reviewId', 'events', 'stale', 'staleReasons', 'acknowledged'],
  'count.review_returned': ['reviewId'],
  // `reason` here is a fixed code (user_mismatch, wrong_business), not typed text
  'count.review_identity_denied': ['reviewId', 'reason', 'deviceId'],
  'count.review_idempotency_conflict': ['reviewId', 'deviceId'],
  // the access guard's denial record
  'count.review_confirm_denied': ['permission', 'role', 'resourceType', 'resourceId', 'deviceId'],
  'count.review_return_denied': ['permission', 'role', 'resourceType', 'resourceId', 'deviceId'],
};

const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const ID_OR_DATE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?)$/i;
const PHONE_LIKE = /\+?\d[\d\s-]{8,}\d/;

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface AuditRow {
  action: string;
  outcome: string;
  metadata: Record<string, unknown>;
}

describe('audit metadata holds no personal information', () => {
  let rows: AuditRow[];
  const exercised = new Set<string>();

  beforeAll(async () => {
    const t = await api.register({
      email: CANARY.ownerEmail,
      ownerName: CANARY.ownerName,
    });
    const owner = t.owner;
    const call = api.call.bind(api);
    const manager = await api.addStaff(owner.accessToken, 'manager');
    const attendant = await api.addStaff(owner.accessToken, 'attendant', {
      email: CANARY.staffEmail,
      phone: CANARY.staffPhone,
      displayName: CANARY.staffName,
    });
    const minutesAgo = (m: number) =>
      new Date(api.clock.now().getTime() - m * 60_000).toISOString();
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

    // invites: revoke one
    const inv = await call('POST', '/staff/invites', {
      token: owner.accessToken,
      body: { role: 'attendant' },
    });
    await call('DELETE', `/staff/invites/${inv.json<{ id: string }>().id}`, {
      token: owner.accessToken,
    });

    // staff: an account created directly (D-073)
    await call('POST', '/staff', {
      token: owner.accessToken,
      body: {
        role: 'attendant',
        displayName: 'Direct Staff',
        email: uniqueEmail('direct'),
        temporaryPassword: 'temporary pass word 4821',
      },
    });

    // staff: rename, escalation attempts, a reset
    await call('PATCH', `/staff/${attendant.user.id}`, {
      token: owner.accessToken,
      body: { displayName: CANARY.renamed },
    });
    await call('POST', '/staff/invites', { token: manager.accessToken, body: { role: 'manager' } });
    await call('PATCH', `/staff/${owner.user.id}`, {
      token: manager.accessToken,
      body: { displayName: 'Hijack' },
    });
    await call('PATCH', `/staff/${manager.user.id}`, {
      token: manager.accessToken,
      body: { role: 'owner' },
    });
    // a manager resetting their own password is refused and audited as staff.action_denied
    await call('POST', `/staff/${manager.user.id}/reset-code`, { token: manager.accessToken });
    const reset = await call('POST', `/staff/${attendant.user.id}/reset-code`, {
      token: owner.accessToken,
    });
    await call('POST', '/auth/reset-password', {
      body: { code: reset.json<{ code: string }>().code, newPassword: `${STRONG_PASSWORD}-reset` },
    });

    // password change, refresh reuse
    await call('POST', '/auth/change-password', {
      token: manager.accessToken,
      body: { currentPassword: STRONG_PASSWORD, newPassword: `${STRONG_PASSWORD}-new` },
    });
    const login = (await api.login(t.email)).json<{ refreshToken: string }>();
    await call('POST', '/auth/refresh', { body: { refreshToken: login.refreshToken } });
    await call('POST', '/auth/refresh', { body: { refreshToken: login.refreshToken } });

    // catalogue and stock
    const mk = async (name: string, reorder = 0) => {
      const id = randomUUID();
      const unit = randomUUID();
      const r = await call('POST', '/products', {
        token: owner.accessToken,
        body: {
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
        },
      });
      expect(r.statusCode, r.body).toBe(204);
      return { id, unit };
    };
    // audit log: a failed sign-in on a known account, a sign-out, and catalogue changes
    await api.login(t.email, 'not the right password at all');
    const again = (await api.login(t.email)).json<{ refreshToken: string }>();
    await call('POST', '/auth/logout', { body: { refreshToken: again.refreshToken } });
    {
      const p = await mk('Audit Ewa');
      const key = () => ({ 'idempotency-key': randomUUID() });
      await call('PATCH', `/products/${p.id}`, {
        token: owner.accessToken,
        body: { name: 'Audit Ewa (brown)' },
        headers: key(),
      });
      await call('PUT', `/products/${p.id}/units`, {
        token: owner.accessToken,
        body: [
          {
            id: p.unit,
            name: 'kg',
            factor: 1,
            isBase: true,
            isDefaultSale: true,
            allowFraction: true,
          },
          {
            id: randomUUID(),
            name: 'cup',
            factor: 0.25,
            isBase: false,
            isDefaultSale: false,
            allowFraction: false,
          },
        ],
        headers: key(),
      });
      await call('DELETE', `/products/${p.id}`, { token: owner.accessToken, headers: key() });
      const supplierId = randomUUID();
      await call('PUT', `/suppliers/${supplierId}`, {
        token: owner.accessToken,
        body: { name: 'Audit Supplier', leadTimeDays: 2 },
        headers: key(),
      });
      await call('PUT', `/purchase-orders/${randomUUID()}`, {
        token: owner.accessToken,
        body: { supplierId, status: 'draft', lines: [] },
        headers: key(),
      });
      await call('POST', '/products/from-catalogue', {
        token: owner.accessToken,
        body: { items: [{ templateKey: 'egusi', id: randomUUID() }] },
      });
    }

    const pushEvents = async (events: unknown[]) => {
      const r = await call('POST', '/sync/events', { token: owner.accessToken, body: { events } });
      expect(r.statusCode, r.body).toBe(200);
      return r.json<{ rejected: unknown[] }>();
    };
    const stockIn = (
      p: { id: string; unit: string },
      qty: number,
      extra: Record<string, unknown> = {},
    ) => {
      const payload = {
        batchId: randomUUID(),
        unitId: p.unit,
        qty,
        qtyBase: qty,
        totalCostMinor: qty * 100,
        ...extra,
      };
      return {
        id: randomUUID(),
        type: 'stock_in',
        productId: p.id,
        occurredAt: minutesAgo(120),
        payload,
      };
    };

    // an idempotency conflict: the same event id sent again with different content
    const rice = await mk('Audit rice');
    const ev = stockIn(rice, 5);
    await pushEvents([ev]);
    await pushEvents([{ ...ev, payload: { ...ev.payload, qty: 6, qtyBase: 6 } }]);

    // a refused attendant void (someone else's sale): audited as sync.void_denied. The attendant's
    // old sessions ended with the password reset above, so sign in again with the new password.
    const riceSale = {
      id: randomUUID(),
      type: 'sale',
      productId: rice.id,
      occurredAt: minutesAgo(5),
      payload: { unitId: rice.unit, qty: 1, qtyBase: 1, unitPriceMinor: 500, totalMinor: 500 },
    };
    await pushEvents([riceSale]);
    const attendantAgain = (await api.login(attendant.email, `${STRONG_PASSWORD}-reset`)).json<{
      accessToken: string;
    }>();
    const refusedVoid = await call('POST', '/sync/events', {
      token: attendantAgain.accessToken,
      body: {
        events: [
          {
            id: randomUUID(),
            type: 'sale_void',
            productId: rice.id,
            occurredAt: minutesAgo(1),
            payload: { saleEventId: riceSale.id },
          },
        ],
      },
    });
    expect(refusedVoid.json<{ rejected: { code: string }[] }>().rejected[0]?.code).toBe(
      'forbidden',
    );

    // a negative-stock flag, resolved
    const beans = await mk('Audit beans');
    await pushEvents([
      {
        id: randomUUID(),
        type: 'sale',
        productId: beans.id,
        occurredAt: minutesAgo(90),
        payload: { unitId: beans.unit, qty: 2, qtyBase: 2, unitPriceMinor: 500, totalMinor: 1000 },
      },
    ]);
    const flags = (
      await call('GET', '/sync/conflicts?status=open', { token: owner.accessToken })
    ).json<{ id: string }[]>();
    if (flags[0] !== undefined)
      await call('POST', `/sync/conflicts/${flags[0].id}/resolve`, {
        token: owner.accessToken,
        body: { action: 'accept' },
      });

    // an approval of an expired batch
    const milk = await mk('Audit milk');
    const expired = stockIn(milk, 3, { expiryDate: '2020-01-01' });
    await pushEvents([expired]);
    await call('POST', `/stock/${milk.id}/batches/${expired.payload.batchId}/approve-expired`, {
      token: owner.accessToken,
      body: { note: CANARY.approvalNote },
    });

    // alerts: a low-stock alert, read by one user and dismissed by another
    const lowStock = await mk('Audit low stock', 10);
    await pushEvents([stockIn(lowStock, 1)]);
    await api.app.get(AlertsJob, { strict: false }).runOnce();
    const alerts = (await call('GET', '/alerts', { token: owner.accessToken })).json<
      { id: string }[]
    >();
    if (alerts[0] !== undefined) {
      await call('PATCH', `/alerts/${alerts[0].id}`, {
        token: owner.accessToken,
        body: { status: 'read' },
      });
      await call('PATCH', `/alerts/${alerts[0].id}`, {
        token: manager.accessToken,
        body: { status: 'dismissed' },
      });
    }

    // push subscription and its revocation
    const sub = await api.app.inject({
      method: 'POST',
      url: '/push/subscriptions',
      headers: bearer(manager.accessToken),
      remoteAddress: '10.0.0.1',
      payload: {
        endpoint: CANARY.pushEndpoint,
        keys: {
          p256dh: randomBytes(65).toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        },
      },
    });
    expect(sub.statusCode, sub.body).toBe(201);
    await call('DELETE', `/push/subscriptions/${sub.json<{ id: string }>().id}`, {
      token: manager.accessToken,
    });

    // a report export
    await call('GET', '/reports/export.csv?kind=stock', { token: owner.accessToken });

    // count review: submit, conflict, identity denial, confirm denied, return denied, return, confirm
    const countBody = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      businessId: t.businessId,
      countedByUserId: manager.user.id,
      deviceId: 'phone-1',
      scope: 'partial',
      startedAt: minutesAgo(40),
      submittedAt: minutesAgo(10),
      lines: [
        {
          productId: rice.id,
          unitId: rice.unit,
          countedQty: '4',
          countedBase: '4',
          expectedBase: '5',
          countedAt: minutesAgo(30),
        },
      ],
      ...extra,
    });
    const c1 = randomUUID();
    const c2 = randomUUID();
    await call('POST', '/stock/counts', { token: manager.accessToken, body: countBody(c1) });
    await call('POST', '/stock/counts', {
      token: manager.accessToken,
      body: countBody(c1, {
        lines: [{ ...countBody(c1).lines[0], countedQty: '3', countedBase: '3' }],
      }),
    });
    await call('POST', '/stock/counts', {
      token: manager.accessToken,
      body: countBody(randomUUID(), { countedByUserId: owner.user.id }),
    });
    await call('POST', '/stock/counts', { token: manager.accessToken, body: countBody(c2) });
    const attToken = (await api.login(CANARY.staffEmail, `${STRONG_PASSWORD}-reset`)).json<{
      accessToken: string;
    }>().accessToken;
    await call('POST', `/stock/counts/${c1}/confirm`, { token: attToken, body: {} });
    await call('POST', `/stock/counts/${c1}/return`, { token: attToken, body: { reason: 'x' } });
    await call('POST', `/stock/counts/${c1}/return`, {
      token: owner.accessToken,
      body: { reason: CANARY.returnReason },
    });
    await call('POST', `/stock/counts/${c2}/confirm`, {
      token: owner.accessToken,
      body: { acknowledgeChangesSinceCount: true },
    });

    const discardId = randomUUID();
    await call('POST', '/audit/device-records', {
      token: owner.accessToken,
      body: {
        id: discardId,
        at: minutesAgo(1),
        deviceId: owner.deviceId,
        businessId: t.businessId,
        action: 'outbox.discard',
        byUserId: owner.user.id,
        byUserName: CANARY.renamed,
        ofUserId: owner.user.id,
        counts: { sale: 1 },
        items: [{ kind: 'sale', id: randomUUID(), productName: 'Rice', qty: 1 }],
      },
    });
    await call('GET', `/audit/device-records/${discardId}`, { token: owner.accessToken });
    await call('GET', `/audit/device-records/${discardId}`, { token: attToken });

    const c = await api.db.ownerClient();
    try {
      rows = (
        await c.query<AuditRow>(
          `SELECT action, outcome, metadata FROM audit_log WHERE business_id = $1 ORDER BY created_at, id`,
          [t.businessId],
        )
      ).rows;
    } finally {
      await c.end();
    }
    for (const r of rows) exercised.add(r.action);
  }, 120_000);

  it('allows a key set for every action the code can write, and fails on a new unlisted action', () => {
    const source = readFileSync('src/modules/auth/audit.service.ts', 'utf8');
    const union = /export type AuditAction =([\s\S]*?);/.exec(source)?.[1] ?? '';
    const actions = [...union.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1] ?? '');
    expect(actions.length).toBeGreaterThan(20);
    expect(actions.filter((a) => ALLOWED[a] === undefined)).toEqual([]);
    expect(Object.keys(ALLOWED).filter((a) => !actions.includes(a))).toEqual([]);
  });

  it('exercised the audit actions through the real API (and says which it could not)', () => {
    const all = Object.keys(ALLOWED);
    const missing = all.filter((a) => !exercised.has(a)).sort();
    // Anything listed here was NOT triggered by this scenario, so its metadata was only reviewed in
    // the source, not observed. The list must shrink, never grow, without a reason written here.
    expect(missing).toEqual([]);
  });

  it('every audit row uses only allowed metadata keys and scalar values', () => {
    expect(rows.length).toBeGreaterThan(25);
    const unknownActions = rows.filter((r) => ALLOWED[r.action] === undefined).map((r) => r.action);
    expect(unknownActions).toEqual([]);
    for (const r of rows) {
      const keys = Object.keys(r.metadata);
      const extra = keys.filter((k) => !(ALLOWED[r.action] ?? []).includes(k));
      expect(extra, `${r.action} has unexpected metadata keys`).toEqual([]);
      for (const [k, v] of Object.entries(r.metadata)) {
        expect(
          v === null || ['string', 'number', 'boolean'].includes(typeof v),
          `${r.action}.${k} must be a scalar`,
        ).toBe(true);
      }
    }
  });

  it('no metadata value looks like an email or phone number or equals anything the scenario typed in', () => {
    const typed = Object.values(CANARY);
    for (const r of rows) {
      for (const [k, v] of Object.entries(r.metadata)) {
        const s = String(v);
        expect(s, `${r.action}.${k}`).not.toMatch(EMAIL_LIKE);
        // ids (UUIDs) and ISO dates are not phone numbers
        if (!ID_OR_DATE.test(s)) expect(s, `${r.action}.${k}`).not.toMatch(PHONE_LIKE);
        for (const c of typed) expect(s, `${r.action}.${k}`).not.toContain(c);
      }
    }
    // the whole stored row, not just the metadata, carries none of it either
    const whole = JSON.stringify(rows);
    for (const c of typed) expect(whole).not.toContain(c);
  });
});
