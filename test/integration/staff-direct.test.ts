import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, uniqueEmail, type Api, type Tenant } from '../support/api.js';

/**
 * D-073: an owner (or a manager, for attendants) creates a person's account directly with a
 * temporary password. The person must choose their own password before anything else works, and
 * the server enforces that (403 password_change_required), not only the screen.
 */
let api: Api;
let t: Tenant;
beforeAll(async () => {
  api = await startApi();
  t = await api.register();
});
afterAll(async () => {
  await api.close();
});

const TEMP = 'temporary pass word 4821';

interface Member {
  id: string;
  displayName: string;
  role: string;
  email: string | null;
  phone: string | null;
  awaitingFirstSignIn: boolean;
}

const create = (token: string, body: Record<string, unknown>) =>
  api.call('POST', '/staff', { token, body });

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

describe('POST /staff: who may add whom', () => {
  it('the owner adds a manager (admin); the account exists at once, waiting for its first sign-in', async () => {
    const email = uniqueEmail('admin');
    const res = await create(t.owner.accessToken, {
      role: 'manager',
      displayName: 'Bisi Admin',
      email,
      temporaryPassword: TEMP,
    });
    expect(res.statusCode).toBe(201);
    const m = res.json<Member>();
    expect(m).toMatchObject({
      role: 'manager',
      displayName: 'Bisi Admin',
      email,
      awaitingFirstSignIn: true,
    });
    expect(res.body).not.toMatch(/hash|argon2|temporary pass/i);
    const audit = await ownerQuery<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_log WHERE business_id = $1 AND target_user_id = $2`,
      [t.businessId, m.id],
    );
    expect(audit).toEqual([{ action: 'staff.created', metadata: { role: 'manager' } }]);
  });

  it('a manager adds an attendant (staff), by phone number', async () => {
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const phone = `+23480${String(Date.now()).slice(-8)}`;
    const res = await create(manager.accessToken, {
      role: 'attendant',
      displayName: 'Tunde Staff',
      phone,
      temporaryPassword: TEMP,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Member>()).toMatchObject({ role: 'attendant', phone, email: null });
  });

  it('a manager cannot add a manager (403, audited); an attendant cannot add anyone (403)', async () => {
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const byManager = await create(manager.accessToken, {
      role: 'manager',
      displayName: 'Not Allowed',
      email: uniqueEmail('nope'),
      temporaryPassword: TEMP,
    });
    expect(byManager.statusCode).toBe(403);
    const denied = await ownerQuery<{ n: string }>(
      `SELECT count(*) AS n FROM audit_log WHERE business_id = $1 AND actor_user_id = $2
         AND action = 'privilege_escalation_denied' AND outcome = 'denied'`,
      [t.businessId, manager.user.id],
    );
    expect(Number(denied[0]?.n)).toBe(1);

    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    const byAttendant = await create(attendant.accessToken, {
      role: 'attendant',
      displayName: 'Not Allowed',
      email: uniqueEmail('nope'),
      temporaryPassword: TEMP,
    });
    expect(byAttendant.statusCode).toBe(403);
  });

  it('refuses: no email or phone (400), a weak temporary password (400), an email already in use (409), an owner role (400)', async () => {
    const noId = await create(t.owner.accessToken, {
      role: 'attendant',
      displayName: 'No Login',
      temporaryPassword: TEMP,
    });
    expect(noId.statusCode).toBe(400);

    const weak = await create(t.owner.accessToken, {
      role: 'attendant',
      displayName: 'Weak',
      email: uniqueEmail('weak'),
      temporaryPassword: 'password123',
    });
    expect(weak.statusCode).toBe(400);

    const taken = await create(t.owner.accessToken, {
      role: 'attendant',
      displayName: 'Taken',
      email: t.email,
      temporaryPassword: TEMP,
    });
    expect(taken.statusCode).toBe(409);

    const owner = await create(t.owner.accessToken, {
      role: 'owner',
      displayName: 'Second Owner',
      email: uniqueEmail('owner2'),
      temporaryPassword: TEMP,
    });
    expect(owner.statusCode).toBe(400);
  });
});

describe('first sign-in with a temporary password (enforced by the server)', () => {
  it('only /me and change-password work until the person chooses a password; then everything does', async () => {
    const email = uniqueEmail('first');
    const created = (
      await create(t.owner.accessToken, {
        role: 'attendant',
        displayName: 'Ngozi First',
        email,
        temporaryPassword: TEMP,
      })
    ).json<Member>();

    const login = await api.login(email, TEMP);
    expect(login.statusCode).toBe(200);
    const s = login.json<{ accessToken: string }>();

    const me = await api.call('GET', '/me', { token: s.accessToken });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ user: { mustChangePassword: boolean } }>().user.mustChangePassword).toBe(true);

    for (const url of ['/sync/pull', '/alerts', '/catalogue/templates']) {
      const blocked = await api.call('GET', url, { token: s.accessToken });
      expect(blocked.statusCode, url).toBe(403);
      expect(blocked.json<{ code: string }>().code, url).toBe('password_change_required');
    }

    const changed = await api.call('POST', '/auth/change-password', {
      token: s.accessToken,
      body: { currentPassword: TEMP, newPassword: 'my very own pass phrase 77' },
    });
    expect(changed.statusCode).toBe(204);

    expect((await api.call('GET', '/sync/pull', { token: s.accessToken })).statusCode).toBe(200);
    expect(
      (await api.call('GET', '/me', { token: s.accessToken })).json<{
        user: { mustChangePassword: boolean };
      }>().user.mustChangePassword,
    ).toBe(false);
    const staff = (await api.call('GET', '/staff', { token: t.owner.accessToken })).json<
      Member[]
    >();
    expect(staff.find((p) => p.id === created.id)?.awaitingFirstSignIn).toBe(false);
    // the temporary password no longer works
    expect((await api.login(email, TEMP)).statusCode).toBe(401);
  });

  it('people who joined by invite or signed up themselves are never blocked', async () => {
    const invited = await api.addStaff(t.owner.accessToken, 'attendant');
    expect((await api.call('GET', '/sync/pull', { token: invited.accessToken })).statusCode).toBe(
      200,
    );
    expect((await api.call('GET', '/sync/pull', { token: t.owner.accessToken })).statusCode).toBe(
      200,
    );
  });
});
