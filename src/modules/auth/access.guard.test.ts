import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_METADATA } from '../../platform/http/access.js';
import { ApiException } from '../../platform/http/errors.js';
import { AUDIT_DENIED_METADATA, type AuditDeniedRule } from './access.decorators.js';
import { AccessGuard } from './access.guard.js';
import type { AuditEntry, AuditService } from './audit.service.js';
import type { AuthContext } from './auth-context.js';
import type { OperatorSessionService } from './operator-session.service.js';
import type { SessionService } from './session.service.js';
import type { TokenService } from './token.service.js';

/** DEF-028: refused confirm/return attempts are audited, and auditing never decides access. */

const REVIEW_ID = '6b1f8c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b';
const RULE: AuditDeniedRule = {
  action: 'count.review_confirm_denied',
  resourceType: 'count_review',
  resourceParam: 'id',
};

function setup(opts: {
  role: AuthContext['role'];
  rule?: AuditDeniedRule;
  record?: (e: AuditEntry) => Promise<void>;
  id?: string;
}) {
  const auth: AuthContext = {
    userId: 'u-1',
    businessId: 'b-1',
    role: opts.role,
    displayName: 'Amaka',
    sessionId: 's-1',
    deviceId: 'd-1',
    mustChangePassword: false,
  };
  const handler = () => undefined;
  class Ctrl {}
  Reflect.defineMetadata(
    ACCESS_METADATA,
    { kind: 'permission', permission: 'count.submit' },
    handler,
  );
  if (opts.rule !== undefined) Reflect.defineMetadata(AUDIT_DENIED_METADATA, opts.rule, handler);
  const recordStandalone = vi.fn(opts.record ?? (() => Promise.resolve()));
  const guard = new AccessGuard(
    new Reflector(),
    { verify: () => Promise.resolve({}) } as unknown as TokenService,
    { authenticate: () => Promise.resolve(auth) } as unknown as SessionService,
    { recordStandalone } as unknown as AuditService,
    {} as unknown as OperatorSessionService,
  );
  const request = {
    headers: { authorization: 'Bearer aaa.bbb.ccc' },
    params: { id: opts.id ?? REVIEW_ID },
    body: { reason: 'private words', acknowledgeChangesSinceCount: true },
  };
  const context = {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => Ctrl,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return { guard, context, recordStandalone };
}

const forbidden = (p: Promise<unknown>) =>
  expect(p).rejects.toSatisfy((e: unknown) => e instanceof ApiException && e.code === 'forbidden');

describe('AccessGuard: audited refusals (AuditDenied)', () => {
  it('records the refusal before answering 403: actor, business, action and resource, never the body', async () => {
    const { guard, context, recordStandalone } = setup({ role: 'attendant', rule: RULE });
    await forbidden(guard.canActivate(context));
    expect(recordStandalone).toHaveBeenCalledTimes(1);
    expect(recordStandalone).toHaveBeenCalledWith({
      businessId: 'b-1',
      actorUserId: 'u-1',
      action: 'count.review_confirm_denied',
      outcome: 'denied',
      metadata: {
        permission: 'count.submit',
        role: 'attendant',
        resourceType: 'count_review',
        resourceId: REVIEW_ID,
        deviceId: 'd-1',
      },
    });
    expect(JSON.stringify(recordStandalone.mock.calls)).not.toContain('private words');
  });

  it('still refuses when the audit record cannot be written', async () => {
    const { guard, context, recordStandalone } = setup({
      role: 'attendant',
      rule: RULE,
      record: () => Promise.reject(new Error('database unavailable')),
    });
    await forbidden(guard.canActivate(context));
    expect(recordStandalone).toHaveBeenCalledTimes(1);
  });

  it('records no resource id when the route parameter is not a UUID', async () => {
    const { guard, context, recordStandalone } = setup({
      role: 'attendant',
      rule: RULE,
      id: "x'; DROP",
    });
    await forbidden(guard.canActivate(context));
    expect(recordStandalone.mock.calls[0]?.[0]?.metadata).toMatchObject({ resourceId: null });
  });

  it('allows owners and managers without writing anything', async () => {
    for (const role of ['owner', 'manager'] as const) {
      const { guard, context, recordStandalone } = setup({ role, rule: RULE });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(recordStandalone).not.toHaveBeenCalled();
    }
  });

  it('does not audit refusals on routes without AuditDenied', async () => {
    const { guard, context, recordStandalone } = setup({ role: 'attendant' });
    await forbidden(guard.canActivate(context));
    expect(recordStandalone).not.toHaveBeenCalled();
  });
});
