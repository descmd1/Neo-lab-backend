import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startApi,
  STRONG_PASSWORD,
  uniqueEmail,
  type Api,
  type Session,
  type Tenant,
} from '../support/api.js';

let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

interface ErrorBody {
  code: string;
  message: string;
  details?: { field: string; rule: string }[];
}
interface Team {
  t: Tenant;
  manager: Session & { email: string };
  manager2: Session & { email: string };
  attendant: Session & { email: string };
}

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** A business with an owner, two managers and an attendant. */
async function team(): Promise<Team> {
  const t = await api.register();
  const manager = await api.addStaff(t.owner.accessToken, 'manager');
  const manager2 = await api.addStaff(t.owner.accessToken, 'manager');
  const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
  return { t, manager, manager2, attendant };
}

const invite = (token: string, body: Record<string, unknown>) =>
  api.call('POST', '/staff/invites', { token, body });
const accept = (body: Record<string, unknown>, ip?: string) =>
  api.call('POST', '/auth/accept-invite', { body, ...(ip === undefined ? {} : { ip }) });
const patch = (token: string, id: string, body: Record<string, unknown>) =>
  api.call('PATCH', `/staff/${id}`, { token, body });

async function audits(businessId: string, action: string) {
  return ownerQuery<{
    actor_user_id: string;
    target_user_id: string | null;
    outcome: string;
    metadata: Record<string, unknown>;
  }>(
    'SELECT actor_user_id, target_user_id, outcome, metadata FROM audit_log WHERE business_id = $1 AND action = $2 ORDER BY created_at, id',
    [businessId, action],
  );
}

const userCount = async (businessId: string) =>
  Number(
    (
      await ownerQuery<{ n: string }>(
        'SELECT count(*)::text AS n FROM app_user WHERE business_id = $1',
        [businessId],
      )
    )[0]?.n,
  );

describe('POST /staff/invites', () => {
  it('lets the owner invite an attendant and a manager; the code is returned once and stored hashed', async () => {
    const t = await api.register();
    const res = await invite(t.owner.accessToken, { role: 'attendant', inviteeName: ' Tola ' });
    expect(res.statusCode).toBe(201);
    const body = res.json<{
      id: string;
      code: string;
      role: string;
      inviteeName: string;
      expiresAt: string;
    }>();
    expect(body).toMatchObject({ role: 'attendant', inviteeName: 'Tola' });
    expect(body.code).toMatch(/^inv\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect(new Date(body.expiresAt).getTime() - api.clock.now().getTime()).toBe(72 * 3_600_000);

    const rows = await ownerQuery<Record<string, unknown>>('SELECT * FROM invite WHERE id = $1', [
      body.id,
    ]);
    expect(JSON.stringify(rows)).not.toContain(body.code);
    expect(rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);

    expect((await invite(t.owner.accessToken, { role: 'manager' })).statusCode).toBe(201);
  });

  it('lets a manager invite an attendant', async () => {
    const { manager } = await team();
    expect((await invite(manager.accessToken, { role: 'attendant' })).statusCode).toBe(201);
  });

  it('refuses a manager inviting a manager, creates nothing, and audits the attempt', async () => {
    const { t, manager } = await team();
    const before = await ownerQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM invite WHERE business_id = $1',
      [t.businessId],
    );
    const res = await invite(manager.accessToken, { role: 'manager' });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().code).toBe('forbidden');
    const after = await ownerQuery<{ n: string }>(
      'SELECT count(*)::text AS n FROM invite WHERE business_id = $1',
      [t.businessId],
    );
    expect(after[0]?.n).toBe(before[0]?.n);

    const log = await audits(t.businessId, 'privilege_escalation_denied');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actor_user_id: manager.user.id,
      outcome: 'denied',
      metadata: {
        operation: 'invite.create',
        reason: 'manager_requires_owner',
        actorRole: 'manager',
        attemptedRole: 'manager',
      },
    });
  });

  it('refuses an attendant outright', async () => {
    const { t, attendant } = await team();
    for (const role of ['attendant', 'manager']) {
      expect((await invite(attendant.accessToken, { role })).statusCode).toBe(403);
    }
    expect(
      await ownerQuery('SELECT 1 FROM invite WHERE created_by = $1', [attendant.user.id]),
    ).toHaveLength(0);
    expect(t.businessId).toBeTruthy();
  });

  it('requires sign-in', async () => {
    expect(
      (await api.call('POST', '/staff/invites', { body: { role: 'attendant' } })).statusCode,
    ).toBe(401);
  });

  it.each([
    ['the owner role', { role: 'owner' }],
    ['no role', {}],
    ['an unknown role', { role: 'admin' }],
    ['a business id (mass assignment)', { role: 'attendant', businessId: randomUUID() }],
    ['an expiry (mass assignment)', { role: 'attendant', expiresAt: '2999-01-01T00:00:00Z' }],
  ])('rejects %s', async (_label, body) => {
    const t = await api.register();
    const res = await invite(t.owner.accessToken, body);
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('validation_failed');
    expect(
      await ownerQuery('SELECT 1 FROM invite WHERE business_id = $1', [t.businessId]),
    ).toHaveLength(0);
  });

  it('records who created the invite', async () => {
    const { t, manager } = await team();
    await invite(manager.accessToken, { role: 'attendant' });
    const log = await audits(t.businessId, 'invite.created');
    // rows written in one test can share a timestamp, so match by actor, not by position
    const mine = log.filter((l) => l.actor_user_id === manager.user.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ outcome: 'success', metadata: { role: 'attendant' } });
  });
});

describe('POST /auth/accept-invite', () => {
  async function freshInvite(role: 'attendant' | 'manager' = 'attendant') {
    const t = await api.register();
    const res = await invite(t.owner.accessToken, { role });
    return { t, ...res.json<{ id: string; code: string }>() };
  }
  const body = (code: string, extra: Record<string, unknown> = {}) => ({
    code,
    displayName: 'Tola Bello',
    email: uniqueEmail('new'),
    password: STRONG_PASSWORD,
    ...extra,
  });

  it('creates the user with exactly the invited role, in the inviter’s business, and signs them in', async () => {
    const { t, id, code } = await freshInvite('attendant');
    const res = await accept(body(code));
    expect(res.statusCode).toBe(201);
    const session = res.json<{ accessToken: string; user: { id: string; role: string } }>();
    expect(session.user.role).toBe('attendant');

    const me = await api.call('GET', '/me', { token: session.accessToken });
    expect(me.json()).toMatchObject({
      business: { id: t.businessId },
      user: { role: 'attendant' },
    });

    const inv = await ownerQuery<{ accepted_at: Date; accepted_user_id: string }>(
      'SELECT accepted_at, accepted_user_id FROM invite WHERE id = $1',
      [id],
    );
    expect(inv[0]?.accepted_user_id).toBe(session.user.id);
    expect(inv[0]?.accepted_at.getTime()).toBe(api.clock.now().getTime());
    const log = await audits(t.businessId, 'invite.accepted');
    expect(log).toEqual([
      expect.objectContaining({
        actor_user_id: session.user.id,
        outcome: 'success',
        metadata: { inviteId: id, role: 'attendant' },
      }),
    ]);
  });

  it('a manager invite produces a manager (and only the owner could have issued it)', async () => {
    const { code } = await freshInvite('manager');
    const res = await accept(body(code));
    expect(res.json<{ user: { role: string } }>().user.role).toBe('manager');
    const token = res.json<{ accessToken: string }>().accessToken;
    expect((await api.call('GET', '/staff', { token })).statusCode).toBe(200);
    expect((await invite(token, { role: 'manager' })).statusCode).toBe(403);
  });

  it.each([
    ['a role', { role: 'owner' }],
    ['a business id', { businessId: randomUUID() }],
    ['a status', { status: 'active' }],
  ])('cannot be steered by %s in the request (privilege escalation)', async (_l, extra) => {
    const { t, code } = await freshInvite('attendant');
    const res = await accept(body(code, extra));
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('validation_failed');
    expect(await userCount(t.businessId)).toBe(1); // only the owner
  });

  it('works once only: a reused code is refused and creates no second account', async () => {
    const { t, code } = await freshInvite();
    expect((await accept(body(code))).statusCode).toBe(201);
    const again = await accept(body(code));
    expect(again.statusCode).toBe(410);
    expect(again.json<ErrorBody>().code).toBe('code_used');
    expect(await userCount(t.businessId)).toBe(2);
  });

  it('lets exactly one of two simultaneous redemptions win', async () => {
    const { t, code } = await freshInvite();
    const [a, b] = await Promise.all([accept(body(code)), accept(body(code))]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 410]);
    expect(await userCount(t.businessId)).toBe(2);
  });

  it('refuses an expired code, creates nothing, and says so', async () => {
    const { t, code } = await freshInvite();
    api.clock.advanceHours(73);
    const res = await accept(body(code));
    expect(res.statusCode).toBe(410);
    expect(res.json<ErrorBody>().code).toBe('code_expired');
    expect(await userCount(t.businessId)).toBe(1);
  });

  it('honours the expiry to the second: valid just before, expired at the instant', async () => {
    const a = await freshInvite();
    api.clock.advance(72 * 3_600_000 - 1000);
    expect((await accept(body(a.code))).statusCode).toBe(201);
    const b = await freshInvite();
    api.clock.advance(72 * 3_600_000);
    expect((await accept(body(b.code))).json<ErrorBody>().code).toBe('code_expired');
  });

  it('refuses a revoked code as not valid', async () => {
    const { t, id, code } = await freshInvite();
    expect(
      (await api.call('DELETE', `/staff/invites/${id}`, { token: t.owner.accessToken })).statusCode,
    ).toBe(204);
    const res = await accept(body(code));
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
  });

  it.each([
    ['an unknown but well-formed code', () => `inv.${randomUUID()}.${'A'.repeat(43)}`],
    ['a malformed code', () => 'inv.nope'],
    ['a password-reset code', () => `rst.${randomUUID()}.${'A'.repeat(43)}`],
    ['a refresh token', () => `rt.${randomUUID()}.${'A'.repeat(43)}`],
    ['an oversized code', () => 'x'.repeat(500)],
  ])('refuses %s', async (_label, make) => {
    const res = await accept(body(make()));
    expect([400]).toContain(res.statusCode);
    expect(res.json<ErrorBody>().code).toMatch(/^(invalid_code|validation_failed)$/);
  });

  it('refuses a real code presented under another business id', async () => {
    const a = await freshInvite();
    const b = await api.register();
    const parts = a.code.split('.');
    const res = await accept(body(`${parts[0]}.${b.businessId}.${parts[2]}`));
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('invalid_code');
    expect(await userCount(b.businessId)).toBe(1);
    expect((await accept(body(a.code))).statusCode).toBe(201); // the real one is untouched
  });

  it('keeps the invite unspent when the email is already taken, so it can be retried', async () => {
    const { t, code } = await freshInvite();
    const taken = await accept(body(code, { email: t.email }));
    expect(taken.statusCode).toBe(409);
    expect(taken.json<ErrorBody>().code).toBe('conflict');
    expect(await userCount(t.businessId)).toBe(1);
    expect((await accept(body(code))).statusCode).toBe(201);
  });

  it('refuses an email that is already used by another business', async () => {
    const other = await api.register();
    const { code } = await freshInvite();
    expect((await accept(body(code, { email: other.email.toUpperCase() }))).statusCode).toBe(409);
  });

  it('requires an email or a phone number, and a valid phone', async () => {
    const { code } = await freshInvite();
    const none = await accept({ code, displayName: 'T', password: STRONG_PASSWORD });
    expect(none.statusCode).toBe(400);
    expect(none.json<ErrorBody>().details?.[0]).toMatchObject({ rule: 'identifierRequired' });
    const badPhone = await accept({
      code,
      displayName: 'T',
      phone: '12345',
      password: STRONG_PASSWORD,
    });
    expect(badPhone.statusCode).toBe(400);
    expect(badPhone.json<ErrorBody>().details?.[0]?.field).toBe('phone');
  });

  it('keeps the invite unspent when the password is weak', async () => {
    const { code } = await freshInvite();
    const res = await accept(body(code, { password: 'password1234' }));
    expect(res.statusCode).toBe(400);
    expect((await accept(body(code))).statusCode).toBe(201);
  });

  it('accepts both an email and a phone number for one person', async () => {
    const { code } = await freshInvite();
    const email = uniqueEmail('both');
    const res = await accept(body(code, { email, phone: '+234 803 000 1111' }));
    expect(res.statusCode).toBe(201);
    expect((await api.login(email)).statusCode).toBe(200);
    expect((await api.login('+2348030001111')).statusCode).toBe(200);
  });

  it('limits redemption attempts per address', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '3' } });
    try {
      for (let i = 0; i < 3; i++) {
        const r = await limited.call('POST', '/auth/accept-invite', {
          ip: '198.51.100.4',
          body: {
            code: `inv.${randomUUID()}.${'A'.repeat(43)}`,
            displayName: 'x',
            email: uniqueEmail(),
            password: STRONG_PASSWORD,
          },
        });
        expect(r.statusCode).toBe(400);
      }
      const r = await limited.call('POST', '/auth/accept-invite', {
        ip: '198.51.100.4',
        body: {
          code: `inv.${randomUUID()}.${'A'.repeat(43)}`,
          displayName: 'x',
          email: uniqueEmail(),
          password: STRONG_PASSWORD,
        },
      });
      expect(r.statusCode).toBe(429);
    } finally {
      await limited.close();
    }
  });
});

describe('GET /staff/invites and DELETE /staff/invites/:id', () => {
  it('lists invites with their state and never their codes', async () => {
    const { t, manager } = await team();
    const pending = (await invite(t.owner.accessToken, { role: 'attendant' })).json<{
      id: string;
      code: string;
    }>();
    const revoked = (await invite(t.owner.accessToken, { role: 'attendant' })).json<{
      id: string;
    }>();
    await api.call('DELETE', `/staff/invites/${revoked.id}`, { token: t.owner.accessToken });
    const old = (await invite(t.owner.accessToken, { role: 'attendant' })).json<{ id: string }>();
    // the invites above expire; access tokens (15 minutes) expire too, so sign in again
    api.clock.advanceHours(100);
    const ownerToken = (await api.login(t.email)).json<{ accessToken: string }>().accessToken;
    const managerToken = (await api.login(manager.email)).json<{ accessToken: string }>()
      .accessToken;
    const fresh = (await invite(ownerToken, { role: 'attendant' })).json<{
      id: string;
      code: string;
    }>();
    const accepted = await accept({
      code: fresh.code,
      displayName: 'T',
      email: uniqueEmail(),
      password: STRONG_PASSWORD,
    });
    expect(accepted.statusCode).toBe(201);
    const res = await api.call('GET', '/staff/invites', { token: managerToken });
    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries(
      res.json<{ id: string; status: string }[]>().map((i) => [i.id, i.status]),
    );
    expect(byId[pending.id]).toBe('expired');
    expect(byId[revoked.id]).toBe('revoked');
    expect(byId[old.id]).toBe('expired');
    expect(byId[fresh.id]).toBe('accepted');
    expect(res.body).not.toContain('inv.');
    expect(res.body).not.toContain('token');
  });

  it('is closed to attendants and anonymous callers', async () => {
    const { attendant } = await team();
    expect(
      (await api.call('GET', '/staff/invites', { token: attendant.accessToken })).statusCode,
    ).toBe(403);
    expect((await api.call('GET', '/staff/invites')).statusCode).toBe(401);
  });

  it('only shows the caller’s own business', async () => {
    const a = await api.register();
    const b = await api.register();
    const ia = (await invite(a.owner.accessToken, { role: 'attendant' })).json<{ id: string }>();
    const list = await api.call('GET', '/staff/invites', { token: b.owner.accessToken });
    expect(list.json()).toEqual([]);
    expect(ia.id).toBeTruthy();
  });

  it('revokes idempotently; a manager cannot revoke a manager invite (and it is audited)', async () => {
    const { t, manager } = await team();
    const attendantInvite = (await invite(t.owner.accessToken, { role: 'attendant' })).json<{
      id: string;
    }>();
    const managerInvite = (await invite(t.owner.accessToken, { role: 'manager' })).json<{
      id: string;
      code: string;
    }>();

    expect(
      (
        await api.call('DELETE', `/staff/invites/${attendantInvite.id}`, {
          token: manager.accessToken,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await api.call('DELETE', `/staff/invites/${attendantInvite.id}`, {
          token: manager.accessToken,
        })
      ).statusCode,
    ).toBe(204);

    const denied = await api.call('DELETE', `/staff/invites/${managerInvite.id}`, {
      token: manager.accessToken,
    });
    expect(denied.statusCode).toBe(403);
    expect((await audits(t.businessId, 'privilege_escalation_denied')).at(-1)).toMatchObject({
      actor_user_id: manager.user.id,
      metadata: { operation: 'invite.revoke', attemptedRole: 'manager' },
    });
    // the manager invite is still usable
    expect(
      (
        await accept({
          code: managerInvite.code,
          displayName: 'M',
          email: uniqueEmail(),
          password: STRONG_PASSWORD,
        })
      ).statusCode,
    ).toBe(201);
  });

  it('cannot revoke an invite that was already used', async () => {
    const t = await api.register();
    const inv = (await invite(t.owner.accessToken, { role: 'attendant' })).json<{
      id: string;
      code: string;
    }>();
    await accept({
      code: inv.code,
      displayName: 'T',
      email: uniqueEmail(),
      password: STRONG_PASSWORD,
    });
    const res = await api.call('DELETE', `/staff/invites/${inv.id}`, {
      token: t.owner.accessToken,
    });
    expect(res.statusCode).toBe(410);
    expect(res.json<ErrorBody>().code).toBe('code_used');
  });

  it('answers 404 for an unknown invite or one from another business, and 400 for a bad id', async () => {
    const a = await api.register();
    const b = await api.register();
    const ib = (await invite(b.owner.accessToken, { role: 'attendant' })).json<{
      id: string;
      code: string;
    }>();
    expect(
      (await api.call('DELETE', `/staff/invites/${randomUUID()}`, { token: a.owner.accessToken }))
        .statusCode,
    ).toBe(404);
    expect(
      (await api.call('DELETE', `/staff/invites/${ib.id}`, { token: a.owner.accessToken }))
        .statusCode,
    ).toBe(404);
    expect(
      (await api.call('DELETE', '/staff/invites/not-a-uuid', { token: a.owner.accessToken }))
        .statusCode,
    ).toBe(400);
    // b's invite was not revoked by a's attempt
    expect(
      (
        await accept({
          code: ib.code,
          displayName: 'T',
          email: uniqueEmail(),
          password: STRONG_PASSWORD,
        })
      ).statusCode,
    ).toBe(201);
  });
});

describe('GET /staff', () => {
  it('lists the people in the caller’s business only, without credentials', async () => {
    const { t, manager, attendant } = await team();
    const other = await api.register();
    const res = await api.call('GET', '/staff', { token: manager.accessToken });
    expect(res.statusCode).toBe(200);
    const people = res.json<{ id: string; role: string; status: string }[]>();
    expect(people.map((p) => p.role).sort()).toEqual(['attendant', 'manager', 'manager', 'owner']);
    expect(people.some((p) => p.id === other.owner.user.id)).toBe(false);
    expect(people.find((p) => p.id === attendant.user.id)).toMatchObject({
      status: 'active',
      role: 'attendant',
    });
    expect(res.body).not.toMatch(/password|hash|argon2/i);
    expect(t.businessId).toBeTruthy();
  });

  it('is closed to attendants and anonymous callers', async () => {
    const { attendant } = await team();
    expect((await api.call('GET', '/staff', { token: attendant.accessToken })).statusCode).toBe(
      403,
    );
    expect((await api.call('GET', '/staff')).statusCode).toBe(401);
  });
});

describe('PATCH /staff/:id — who may change whom (D-012)', () => {
  it('owner: renames, promotes, demotes and deactivates anyone but the owner', async () => {
    const { t, manager, attendant } = await team();
    const o = t.owner.accessToken;
    expect(
      await patch(o, attendant.user.id, { displayName: ' Tola B. ' }).then(
        (r) => r.json<{ displayName: string }>().displayName,
      ),
    ).toBe('Tola B.');
    const promote = await patch(o, attendant.user.id, { role: 'manager' });
    expect(promote.json<{ role: string }>().role).toBe('manager');
    // the promoted person now has manager powers at once
    expect((await api.call('GET', '/staff', { token: attendant.accessToken })).statusCode).toBe(
      200,
    );
    expect(
      (await patch(o, attendant.user.id, { role: 'attendant' })).json<{ role: string }>().role,
    ).toBe('attendant');
    expect((await patch(o, manager.user.id, { role: 'attendant' })).statusCode).toBe(200);
    expect(
      (await patch(o, manager.user.id, { status: 'deactivated' })).json<{ status: string }>()
        .status,
    ).toBe('deactivated');
  });

  it('manager: may rename and deactivate attendants', async () => {
    const { manager, attendant } = await team();
    expect(
      (await patch(manager.accessToken, attendant.user.id, { displayName: 'Renamed' })).statusCode,
    ).toBe(200);
    const off = await patch(manager.accessToken, attendant.user.id, { status: 'deactivated' });
    expect(off.statusCode).toBe(200);
    expect(off.json<{ deactivatedAt: string }>().deactivatedAt).toBeTruthy();
    expect(
      (await patch(manager.accessToken, attendant.user.id, { status: 'active' })).statusCode,
    ).toBe(200);
  });

  it('manager: cannot promote an attendant to manager (privilege escalation), audited', async () => {
    const { t, manager, attendant } = await team();
    const res = await patch(manager.accessToken, attendant.user.id, { role: 'manager' });
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().code).toBe('forbidden');
    const after = await ownerQuery<{ role: string }>('SELECT role FROM app_user WHERE id = $1', [
      attendant.user.id,
    ]);
    expect(after[0]?.role).toBe('attendant');
    expect((await audits(t.businessId, 'privilege_escalation_denied')).at(-1)).toMatchObject({
      actor_user_id: manager.user.id,
      target_user_id: attendant.user.id,
      outcome: 'denied',
      metadata: {
        operation: 'staff.update',
        reason: 'role_change_requires_owner',
        attemptedRole: 'manager',
      },
    });
  });

  it('manager: cannot modify, demote or deactivate another manager, audited each time', async () => {
    const { t, manager, manager2 } = await team();
    for (const change of [{ displayName: 'x' }, { role: 'attendant' }, { status: 'deactivated' }]) {
      const res = await patch(manager.accessToken, manager2.user.id, change);
      expect(res.statusCode, JSON.stringify(change)).toBe(403);
    }
    const row = await ownerQuery<{ role: string; status: string; display_name: string }>(
      'SELECT role, status, display_name FROM app_user WHERE id = $1',
      [manager2.user.id],
    );
    expect(row[0]).toEqual({ role: 'manager', status: 'active', display_name: 'Mike Manager' });
    expect(await audits(t.businessId, 'privilege_escalation_denied')).toHaveLength(3);
    // the second manager still works
    expect((await api.call('GET', '/staff', { token: manager2.accessToken })).statusCode).toBe(200);
  });

  it('nobody can modify the owner through the staff API', async () => {
    const { t, manager } = await team();
    for (const token of [manager.accessToken, t.owner.accessToken]) {
      for (const change of [
        { status: 'deactivated' },
        { role: 'attendant' },
        { role: 'manager' },
      ]) {
        expect(
          (await patch(token, t.owner.user.id, change)).statusCode,
          JSON.stringify(change),
        ).toBe(403);
      }
    }
    expect(
      (
        await ownerQuery<{ role: string; status: string }>(
          'SELECT role, status FROM app_user WHERE id = $1',
          [t.owner.user.id],
        )
      )[0],
    ).toEqual({
      role: 'owner',
      status: 'active',
    });
    expect((await api.call('GET', '/me', { token: t.owner.accessToken })).statusCode).toBe(200);
  });

  it('nobody can change their own role or deactivate themselves; a manager may rename themselves', async () => {
    const { t, manager } = await team();
    expect(
      (await patch(manager.accessToken, manager.user.id, { role: 'attendant' })).statusCode,
    ).toBe(403);
    expect(
      (await patch(manager.accessToken, manager.user.id, { status: 'deactivated' })).statusCode,
    ).toBe(403);
    expect(
      (await patch(manager.accessToken, manager.user.id, { displayName: 'Mike M.' })).statusCode,
    ).toBe(200);
    expect(
      (await patch(t.owner.accessToken, t.owner.user.id, { displayName: 'Ada O.' })).statusCode,
    ).toBe(200);
    expect((await api.call('GET', '/staff', { token: manager.accessToken })).statusCode).toBe(200);
  });

  it('attendant: cannot manage anyone, themselves included', async () => {
    const { attendant, manager } = await team();
    for (const id of [attendant.user.id, manager.user.id]) {
      expect((await patch(attendant.accessToken, id, { displayName: 'x' })).statusCode).toBe(403);
      expect((await patch(attendant.accessToken, id, { role: 'manager' })).statusCode).toBe(403);
    }
    const row = await ownerQuery<{ role: string }>('SELECT role FROM app_user WHERE id = $1', [
      attendant.user.id,
    ]);
    expect(row[0]?.role).toBe('attendant');
  });

  it('the owner role can never be assigned', async () => {
    const { t, attendant } = await team();
    for (const token of [t.owner.accessToken]) {
      const res = await patch(token, attendant.user.id, { role: 'owner' });
      expect(res.statusCode).toBe(400);
      expect(res.json<ErrorBody>().code).toBe('validation_failed');
    }
    expect(
      (
        await ownerQuery<{ n: string }>(
          `SELECT count(*)::text AS n FROM app_user WHERE business_id = $1 AND role = 'owner'`,
          [t.businessId],
        )
      )[0]?.n,
    ).toBe('1');
  });

  it.each([
    ['no fields', {}],
    ['a password hash (mass assignment)', { passwordHash: 'x'.repeat(40) }],
    ['a business id (mass assignment)', { businessId: randomUUID() }],
    ['an email (not editable here)', { email: 'x@example.test' }],
    ['an invalid status', { status: 'banned' }],
    ['a blank name', { displayName: '   ' }],
  ])('rejects %s', async (_label, body) => {
    const { t, attendant } = await team();
    const res = await patch(t.owner.accessToken, attendant.user.id, body);
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toBe('validation_failed');
  });

  it('answers 404 for a person who does not exist, and 400 for a malformed id', async () => {
    const t = await api.register();
    expect((await patch(t.owner.accessToken, randomUUID(), { displayName: 'x' })).statusCode).toBe(
      404,
    );
    expect((await patch(t.owner.accessToken, 'nope', { displayName: 'x' })).statusCode).toBe(400);
  });

  it('records each successful change in the audit log without personal data', async () => {
    const { t, attendant } = await team();
    await patch(t.owner.accessToken, attendant.user.id, {
      displayName: 'New Name',
      role: 'manager',
    });
    const log = await audits(t.businessId, 'staff.updated');
    expect(log.at(-1)).toMatchObject({
      actor_user_id: t.owner.user.id,
      target_user_id: attendant.user.id,
      outcome: 'success',
      metadata: { fromRole: 'attendant', toRole: 'manager', renamed: true },
    });
    expect(JSON.stringify(log)).not.toContain('New Name');
    expect(JSON.stringify(log)).not.toContain(attendant.email);
  });
});

describe('POST /staff/:id/reset-code and POST /auth/reset-password (D-011)', () => {
  const reset = (code: string, newPassword = 'a-fresh-passphrase-2026') =>
    api.call('POST', '/auth/reset-password', { body: { code, newPassword } });
  const issue = (token: string, id: string) =>
    api.call('POST', `/staff/${id}/reset-code`, { token });

  it('lets the owner reset an attendant: old password and old sessions die, the new password works', async () => {
    const { t, attendant } = await team();
    const res = await issue(t.owner.accessToken, attendant.user.id);
    expect(res.statusCode).toBe(201);
    const { code, expiresAt } = res.json<{ code: string; expiresAt: string }>();
    expect(code).toMatch(/^rst\./);
    expect(new Date(expiresAt).getTime() - api.clock.now().getTime()).toBe(24 * 3_600_000);

    const done = await reset(code);
    expect(done.statusCode).toBe(204);
    expect((await api.login(attendant.email, STRONG_PASSWORD)).statusCode).toBe(401);
    expect((await api.login(attendant.email, 'a-fresh-passphrase-2026')).statusCode).toBe(200);
    expect((await api.call('GET', '/me', { token: attendant.accessToken })).statusCode).toBe(401);
    expect((await audits(t.businessId, 'password.reset_completed')).at(-1)).toMatchObject({
      actor_user_id: attendant.user.id,
    });
  });

  it('a code works once and then reports it was used', async () => {
    const { t, attendant } = await team();
    const { code } = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>();
    expect((await reset(code)).statusCode).toBe(204);
    const again = await reset(code, 'yet-another-passphrase-77');
    expect(again.statusCode).toBe(410);
    expect(again.json<ErrorBody>().code).toBe('code_used');
    expect((await api.login(attendant.email, 'yet-another-passphrase-77')).statusCode).toBe(401);
  });

  it('a code expires', async () => {
    const { t, attendant } = await team();
    const { code } = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>();
    api.clock.advanceHours(25);
    const res = await reset(code);
    expect(res.statusCode).toBe(410);
    expect(res.json<ErrorBody>().code).toBe('code_expired');
    expect((await api.login(attendant.email)).statusCode).toBe(200);
  });

  it('only the newest code for a person works', async () => {
    const { t, attendant } = await team();
    const first = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>()
      .code;
    const second = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>()
      .code;
    expect((await reset(first)).statusCode).toBe(410);
    expect((await reset(second)).statusCode).toBe(204);
  });

  it('a weak new password is refused and the code is not consumed', async () => {
    const { t, attendant } = await team();
    const { code } = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>();
    const weak = await reset(code, 'password1234');
    expect(weak.statusCode).toBe(400);
    expect(weak.json<ErrorBody>().details?.[0]).toMatchObject({
      field: 'newPassword',
      rule: 'passwordCommon',
    });
    expect((await reset(code)).statusCode).toBe(204);
  });

  it.each([
    ['unknown', () => `rst.${randomUUID()}.${'A'.repeat(43)}`],
    ['malformed', () => 'rst.bad'],
    ['an invite code', () => `inv.${randomUUID()}.${'A'.repeat(43)}`],
  ])('refuses a %s code', async (_label, make) => {
    const res = await reset(make());
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().code).toMatch(/^(invalid_code|validation_failed)$/);
  });

  it('refuses a code for someone who was deactivated after it was issued', async () => {
    const { t, attendant } = await team();
    const { code } = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>();
    await patch(t.owner.accessToken, attendant.user.id, { status: 'deactivated' });
    const res = await reset(code);
    expect(res.statusCode).toBe(403);
    expect(res.json<ErrorBody>().code).toBe('account_deactivated');
  });

  it('will not issue a code for a deactivated person', async () => {
    const { t, attendant } = await team();
    await patch(t.owner.accessToken, attendant.user.id, { status: 'deactivated' });
    expect((await issue(t.owner.accessToken, attendant.user.id)).statusCode).toBe(403);
  });

  it('manager: may reset an attendant; may not reset a manager, the owner or themselves (audited)', async () => {
    const { t, manager, manager2, attendant } = await team();
    expect((await issue(manager.accessToken, attendant.user.id)).statusCode).toBe(201);
    for (const id of [manager2.user.id, t.owner.user.id, manager.user.id]) {
      expect((await issue(manager.accessToken, id)).statusCode).toBe(403);
    }
    const log = await audits(t.businessId, 'privilege_escalation_denied');
    expect(log.map((l) => l.metadata.reason).sort()).toEqual([
      'manager_requires_owner',
      'owner_is_immutable',
    ]);
    expect((await audits(t.businessId, 'staff.action_denied')).at(-1)?.metadata.reason).toBe(
      'self_reset',
    );
  });

  it('owner: may reset a manager', async () => {
    const { t, manager } = await team();
    expect((await issue(t.owner.accessToken, manager.user.id)).statusCode).toBe(201);
  });

  it('attendant and anonymous callers cannot issue codes', async () => {
    const { attendant, manager } = await team();
    expect((await issue(attendant.accessToken, manager.user.id)).statusCode).toBe(403);
    expect((await api.call('POST', `/staff/${manager.user.id}/reset-code`)).statusCode).toBe(401);
  });

  it('answers 404 for a person from another business', async () => {
    const a = await api.register();
    const b = await api.register();
    expect((await issue(a.owner.accessToken, b.owner.user.id)).statusCode).toBe(404);
  });

  it('stores only a hash of the code', async () => {
    const { t, attendant } = await team();
    const { code } = (await issue(t.owner.accessToken, attendant.user.id)).json<{ code: string }>();
    const rows = await ownerQuery('SELECT * FROM password_reset WHERE user_id = $1', [
      attendant.user.id,
    ]);
    expect(JSON.stringify(rows)).not.toContain(code);
  });
});
