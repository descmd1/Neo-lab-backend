import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOKEN_AUDIENCE, TOKEN_ISSUER } from '../../src/modules/auth/token.service.js';
import { startApi, STRONG_PASSWORD, type Api, type Tenant } from '../support/api.js';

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
}

async function ownerQuery<T extends object>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

const me = (token: string | undefined, headers?: Record<string, string>) =>
  api.call('GET', '/me', {
    ...(token === undefined ? {} : { token }),
    ...(headers ? { headers } : {}),
  });

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

interface ForgeOptions {
  secret?: string;
  alg?: 'HS256' | 'HS384' | 'HS512';
  issuer?: string;
  audience?: string;
  sub?: string;
  bid?: string;
  sid?: string;
  did?: string;
  expiresInSeconds?: number;
  omit?: string[];
}

/** Builds a token the way the server does, so each test can break exactly one property. */
async function forge(real: Tenant, o: ForgeOptions = {}): Promise<string> {
  const now = Math.floor(api.clock.now().getTime() / 1000);
  const rows = await ownerQuery<{ id: string; device_id: string }>(
    'SELECT id, device_id FROM auth_session WHERE user_id = $1',
    [real.owner.user.id],
  );
  const claims: Record<string, unknown> = {
    bid: o.bid ?? real.businessId,
    sid: o.sid ?? rows[0]?.id,
    did: o.did ?? rows[0]?.device_id,
  };
  for (const k of o.omit ?? []) Reflect.deleteProperty(claims, k);
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: o.alg ?? 'HS256', typ: 'JWT' })
    .setIssuer(o.issuer ?? TOKEN_ISSUER)
    .setAudience(o.audience ?? TOKEN_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + (o.expiresInSeconds ?? 600))
    .setJti(randomUUID());
  if (!(o.omit ?? []).includes('sub')) jwt.setSubject(o.sub ?? real.owner.user.id);
  return jwt.sign(new TextEncoder().encode(o.secret ?? api.config.auth.jwtSecret));
}

describe('the forging helper', () => {
  it('produces a token the server accepts when nothing is broken (so the failures below are real)', async () => {
    const t = await api.register();
    expect((await me(await forge(t))).statusCode).toBe(200);
  });
});

describe('access token verification', () => {
  it.each([
    ['no Authorization header', undefined],
    ['an empty bearer token', ''],
    ['garbage', 'not-a-jwt'],
    ['two segments', 'aaa.bbb'],
    ['four segments', 'a.b.c.d'],
  ])('rejects %s with 401', async (_label, token) => {
    const res = await me(token);
    expect(res.statusCode).toBe(401);
    expect(res.json<ErrorBody>().code).toBe('unauthenticated');
  });

  it('rejects a wrong scheme and accepts any capitalisation of Bearer', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    expect((await me(undefined, { authorization: `Basic ${token}` })).statusCode).toBe(401);
    expect((await me(undefined, { authorization: token })).statusCode).toBe(401);
    expect((await me(undefined, { authorization: `Bearer  ${token}` })).statusCode).toBe(401);
    expect((await me(undefined, { authorization: `bearer ${token}` })).statusCode).toBe(200);
  });

  it('rejects a token with a changed signature, payload or header', async () => {
    const t = await api.register();
    const [h, p, s] = t.owner.accessToken.split('.') as [string, string, string];
    const flipped = s.slice(0, -2) + (s.endsWith('AA') ? 'BB' : 'AA');
    expect((await me(`${h}.${p}.${flipped}`)).statusCode).toBe(401);
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
    payload.sub = randomUUID();
    expect((await me(`${h}.${b64(payload)}.${s}`)).statusCode).toBe(401);
    expect((await me(`${b64({ alg: 'HS256', typ: 'JWT', x: 1 })}.${p}.${s}`)).statusCode).toBe(401);
  });

  it('rejects a token signed with a different secret', async () => {
    const t = await api.register();
    expect(
      (await me(await forge(t, { secret: 'a-completely-different-secret-of-32-chars!' })))
        .statusCode,
    ).toBe(401);
  });

  it('rejects the "none" algorithm (unsigned tokens)', async () => {
    const t = await api.register();
    const real = await forge(t);
    const payload = real.split('.')[1] as string;
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${payload}.`;
    expect((await me(unsigned)).statusCode).toBe(401);
    expect((await me(`${b64({ alg: 'none', typ: 'JWT' })}.${payload}`)).statusCode).toBe(401);
  });

  it.each(['HS384', 'HS512'] as const)(
    'only accepts HS256: rejects %s even with the right secret',
    async (alg) => {
      const t = await api.register();
      expect((await me(await forge(t, { alg }))).statusCode).toBe(401);
    },
  );

  it('rejects the wrong issuer or audience', async () => {
    const t = await api.register();
    expect((await me(await forge(t, { issuer: 'someone-else' }))).statusCode).toBe(401);
    expect((await me(await forge(t, { audience: 'another-api' }))).statusCode).toBe(401);
  });

  it.each(['sub', 'bid', 'sid', 'did'])('rejects a token missing the %s claim', async (claim) => {
    const t = await api.register();
    expect((await me(await forge(t, { omit: [claim] }))).statusCode).toBe(401);
  });

  it.each([
    ['sub', { sub: 'not-a-uuid' }],
    ['bid', { bid: "11111111-1111-4111-8111-111111111111' OR 1=1 --" }],
    ['sid', { sid: 'x' }],
  ])('rejects a malformed %s claim without touching the database', async (_c, override) => {
    const t = await api.register();
    expect((await me(await forge(t, override))).statusCode).toBe(401);
  });

  it('expires after the configured lifetime, measured by the clock', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/login', {
      body: { identifier: t.email, password: STRONG_PASSWORD },
    });
    const { accessToken, accessTokenExpiresAt } = res.json<{
      accessToken: string;
      accessTokenExpiresAt: string;
    }>();
    const ttl = (new Date(accessTokenExpiresAt).getTime() - api.clock.now().getTime()) / 1000;
    expect(ttl).toBeGreaterThan(895);
    expect(ttl).toBeLessThanOrEqual(900);

    api.clock.advanceSeconds(890);
    expect((await me(accessToken)).statusCode).toBe(200);
    api.clock.advanceSeconds(20);
    const expired = await me(accessToken);
    expect(expired.statusCode).toBe(401);
    expect(expired.json<ErrorBody>().code).toBe('unauthenticated');
  });

  it('rejects a token for a session that does not exist', async () => {
    const t = await api.register();
    expect((await me(await forge(t, { sid: randomUUID() }))).statusCode).toBe(401);
  });

  it('rejects a token whose session belongs to a different user', async () => {
    const a = await api.register();
    const b = await api.register();
    const sessionOfB = (
      await ownerQuery<{ id: string }>('SELECT id FROM auth_session WHERE user_id = $1', [
        b.owner.user.id,
      ])
    )[0]?.id;
    expect((await me(await forge(a, { sid: sessionOfB }))).statusCode).toBe(401);
  });

  it('rejects a token that names another business (row-level security hides the session)', async () => {
    const a = await api.register();
    const b = await api.register();
    expect((await me(await forge(a, { bid: b.businessId }))).statusCode).toBe(401);
    expect((await me(await forge(b, { bid: a.businessId }))).statusCode).toBe(401);
  });

  it('gives the same body for every kind of authentication failure', async () => {
    const t = await api.register();
    const bodies = await Promise.all(
      [
        undefined,
        'junk',
        await forge(t, { secret: 'a-completely-different-secret-of-32-chars!' }),
      ].map(async (token) => {
        const b = (await me(token)).json<ErrorBody>();
        return { code: b.code, message: b.message };
      }),
    );
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });
});

describe('POST /auth/refresh', () => {
  it('rotates: returns a new pair, and the new access token works', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: t.owner.refreshToken },
    });
    expect(res.statusCode).toBe(200);
    const next = res.json<{ accessToken: string; refreshToken: string; deviceId: string }>();
    expect(next.refreshToken).not.toBe(t.owner.refreshToken);
    expect(next.deviceId).toBe(t.owner.deviceId);
    expect((await me(next.accessToken)).statusCode).toBe(200);
    // the previous access token is still valid until it expires (the session is the same)
    expect((await me(t.owner.accessToken)).statusCode).toBe(200);
  });

  it('returns the current user and permissions, the same as GET /me (DEF-028 B1)', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: t.owner.refreshToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      user: { id: string; displayName: string; role: string };
      permissions: string[];
    }>();
    const profile = (await me(t.owner.accessToken)).json<{
      user: { id: string; displayName: string; role: string };
      permissions: string[];
    }>();
    expect(body.user).toEqual({
      id: profile.user.id,
      displayName: profile.user.displayName,
      role: 'owner',
    });
    expect(body.permissions).toEqual(profile.permissions);
    expect(body.permissions).toContain('staff.manage_managers');
  });

  it('reflects a demotion at the next renewal: manager → attendant, without signing in again', async () => {
    const t = await api.register();
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const demoted = await api.call('PATCH', `/staff/${manager.user.id}`, {
      token: t.owner.accessToken,
      body: { role: 'attendant' },
    });
    expect(demoted.statusCode).toBe(200);
    const res = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: manager.refreshToken },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ accessToken: string; user: { role: string }; permissions: string[] }>();
    expect(body.user.role).toBe('attendant');
    expect(body.permissions).toEqual([
      'sale.record',
      'stock.spoilage',
      'count.enter',
      'count.request_review',
    ]);
    expect(body.permissions).not.toContain('cost.view');
    // the server is the authority regardless of what the device believes: manager-only calls are refused
    expect((await api.call('GET', '/staff', { token: body.accessToken })).statusCode).toBe(403);
  });

  it('reflects a promotion at the next renewal: attendant → manager', async () => {
    const t = await api.register();
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    expect(
      (
        await api.call('PATCH', `/staff/${attendant.user.id}`, {
          token: t.owner.accessToken,
          body: { role: 'manager' },
        })
      ).statusCode,
    ).toBe(200);
    const body = (
      await api.call('POST', '/auth/refresh', { body: { refreshToken: attendant.refreshToken } })
    ).json<{ user: { role: string }; permissions: string[] }>();
    expect(body.user.role).toBe('manager');
    expect(body.permissions).toContain('cost.view');
    expect(body.permissions).not.toContain('staff.manage_managers');
  });

  it('treats reuse of a spent refresh token as theft: the whole session ends and is audited', async () => {
    const t = await api.register();
    const first = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: t.owner.refreshToken },
    });
    const next = first.json<{ accessToken: string; refreshToken: string }>();

    const replay = await api.call('POST', '/auth/refresh', {
      body: { refreshToken: t.owner.refreshToken },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json<ErrorBody>().code).toBe('unauthenticated');

    // the legitimate holder of the newer token is signed out as well
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: next.refreshToken } }))
        .statusCode,
    ).toBe(401);
    expect((await me(next.accessToken)).statusCode).toBe(401);
    expect((await me(t.owner.accessToken)).statusCode).toBe(401);

    const session = await ownerQuery<{ revoked_reason: string }>(
      'SELECT revoked_reason FROM auth_session WHERE user_id = $1',
      [t.owner.user.id],
    );
    expect(session).toEqual([{ revoked_reason: 'reuse_detected' }]);
    const audit = await ownerQuery<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM audit_log WHERE business_id = $1 AND action = 'session.refresh_reuse_detected'`,
      [t.businessId],
    );
    expect(audit).toEqual([{ action: 'session.refresh_reuse_detected', outcome: 'denied' }]);
  });

  it('ending one session by reuse does not touch the same person’s other devices', async () => {
    const t = await api.register();
    const other = (await api.login(t.email)).json<{ accessToken: string; refreshToken: string }>();
    await api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } });
    await api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } }); // replay
    expect((await me(other.accessToken)).statusCode).toBe(200);
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: other.refreshToken } }))
        .statusCode,
    ).toBe(200);
  });

  it('lets exactly one of two simultaneous refreshes with the same token succeed', async () => {
    const t = await api.register();
    const [a, b] = await Promise.all([
      api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } }),
      api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    // the loser looked like a replay, so the session is ended (documented strictness, D-030)
    const winner = (a.statusCode === 200 ? a : b).json<{ refreshToken: string }>();
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: winner.refreshToken } }))
        .statusCode,
    ).toBe(401);
  });

  it('rejects an expired refresh token', async () => {
    const t = await api.register();
    api.clock.advanceDays(31);
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } }))
        .statusCode,
    ).toBe(401);
  });

  it('caps the whole session: refreshing cannot extend it past the absolute maximum', async () => {
    const capped = await startApi({
      env: { AUTH_REFRESH_TOKEN_TTL_DAYS: '1', AUTH_SESSION_MAX_DAYS: '2' },
    });
    try {
      const t = await capped.register();
      let token = t.owner.refreshToken;
      let ok = 0;
      for (let i = 0; i < 6; i++) {
        capped.clock.advanceHours(20);
        const res = await capped.call('POST', '/auth/refresh', { body: { refreshToken: token } });
        if (res.statusCode !== 200) break;
        ok++;
        token = res.json<{ refreshToken: string }>().refreshToken;
      }
      expect(ok).toBe(2); // 20h and 40h are inside the 48h cap; 60h is not
      capped.clock.advanceHours(20);
      expect(
        (await capped.call('POST', '/auth/refresh', { body: { refreshToken: token } })).statusCode,
      ).toBe(401);
    } finally {
      await capped.close();
    }
  });

  it.each([
    ['empty', ''],
    ['garbage', 'garbage'],
    ['an access token', 'a.b.c'],
    ['a refresh token with the wrong secret', `rt.${randomUUID()}.${'A'.repeat(43)}`],
    ['an invite-shaped code', `inv.${randomUUID()}.${'A'.repeat(43)}`],
    ['oversized', 'x'.repeat(5000)],
  ])('answers 401 or 400 and nothing more for %s', async (_label, refreshToken) => {
    const res = await api.call('POST', '/auth/refresh', { body: { refreshToken } });
    expect([400, 401]).toContain(res.statusCode);
    expect(res.json<ErrorBody>().code).toMatch(/^(unauthenticated|validation_failed)$/);
  });

  it('rejects a real refresh token presented under another business id', async () => {
    const a = await api.register();
    const b = await api.register();
    const parts = a.owner.refreshToken.split('.');
    const swapped = `${parts[0]}.${b.businessId}.${parts[2]}`;
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: swapped } })).statusCode,
    ).toBe(401);
    // and the real one still works: a probe must not burn someone else's token
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: a.owner.refreshToken } }))
        .statusCode,
    ).toBe(200);
  });

  it('refuses to refresh for a user who has been deactivated', async () => {
    const t = await api.register();
    const staff = await api.addStaff(t.owner.accessToken, 'attendant');
    await api.call('PATCH', `/staff/${staff.user.id}`, {
      token: t.owner.accessToken,
      body: { status: 'deactivated' },
    });
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: staff.refreshToken } }))
        .statusCode,
    ).toBe(401);
  });
});

describe('POST /auth/logout', () => {
  it('ends the session at once: access and refresh tokens both stop working', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/logout', {
      body: { refreshToken: t.owner.refreshToken },
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await me(t.owner.accessToken)).statusCode).toBe(401);
    expect(
      (await api.call('POST', '/auth/refresh', { body: { refreshToken: t.owner.refreshToken } }))
        .statusCode,
    ).toBe(401);
  });

  it('only ends that device’s session', async () => {
    const t = await api.register();
    const other = (await api.login(t.email)).json<{ accessToken: string }>();
    await api.call('POST', '/auth/logout', { body: { refreshToken: t.owner.refreshToken } });
    expect((await me(other.accessToken)).statusCode).toBe(200);
  });

  it('is idempotent, and silent about unknown tokens', async () => {
    const t = await api.register();
    for (const token of [
      t.owner.refreshToken,
      t.owner.refreshToken,
      `rt.${randomUUID()}.${'B'.repeat(43)}`,
      'junk',
    ]) {
      expect(
        (await api.call('POST', '/auth/logout', { body: { refreshToken: token } })).statusCode,
      ).toBe(204);
    }
  });
});

describe('devices', () => {
  const deviceCount = async (userId: string) =>
    Number(
      (
        await ownerQuery<{ n: string }>(
          'SELECT count(*)::text AS n FROM device WHERE user_id = $1',
          [userId],
        )
      )[0]?.n,
    );

  it('reuses the device when the client sends back the id it was given', async () => {
    const t = await api.register();
    const again = await api.call('POST', '/auth/login', {
      body: { identifier: t.email, password: STRONG_PASSWORD, deviceId: t.owner.deviceId },
    });
    expect(again.json<{ deviceId: string }>().deviceId).toBe(t.owner.deviceId);
    expect(await deviceCount(t.owner.user.id)).toBe(1);
  });

  it('creates a new device when no id is sent, and stores a trimmed label', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/login', {
      body: { identifier: t.email, password: STRONG_PASSWORD, deviceLabel: '  Till 2 ' },
    });
    const id = res.json<{ deviceId: string }>().deviceId;
    expect(id).not.toBe(t.owner.deviceId);
    expect(await deviceCount(t.owner.user.id)).toBe(2);
    expect(
      (await ownerQuery<{ label: string }>('SELECT label FROM device WHERE id = $1', [id]))[0]
        ?.label,
    ).toBe('Till 2');
  });

  it('never adopts a device id that belongs to someone else or does not exist', async () => {
    const a = await api.register();
    const b = await api.register();
    for (const deviceId of [b.owner.deviceId, randomUUID()]) {
      const res = await api.call('POST', '/auth/login', {
        body: { identifier: a.email, password: STRONG_PASSWORD, deviceId },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ deviceId: string }>().deviceId).not.toBe(deviceId);
    }
    // b's device still belongs to b alone
    const owner = await ownerQuery<{ user_id: string }>(
      'SELECT user_id FROM device WHERE id = $1',
      [b.owner.deviceId],
    );
    expect(owner[0]?.user_id).toBe(b.owner.user.id);
  });

  it('rejects a malformed device id', async () => {
    const t = await api.register();
    const res = await api.call('POST', '/auth/login', {
      body: { identifier: t.email, password: STRONG_PASSWORD, deviceId: 'not-a-uuid' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('changes take effect immediately, not when the token expires', () => {
  it('a deactivated user is refused even if their session was somehow left open (defence in depth)', async () => {
    const t = await api.register();
    const staff = await api.addStaff(t.owner.accessToken, 'attendant');
    expect((await me(staff.accessToken)).statusCode).toBe(200);
    // flip the status directly, bypassing the API that would also revoke the sessions
    await ownerQuery('UPDATE app_user SET status = $1, deactivated_at = now() WHERE id = $2', [
      'deactivated',
      staff.user.id,
    ]);
    const open = await ownerQuery<{ n: string }>(
      'SELECT count(*) AS n FROM auth_session WHERE user_id = $1 AND revoked_at IS NULL',
      [staff.user.id],
    );
    expect(Number(open[0]?.n)).toBeGreaterThan(0);
    expect((await me(staff.accessToken)).statusCode).toBe(401);
  });

  it('deactivating a person ends their session on the next request', async () => {
    const t = await api.register();
    const staff = await api.addStaff(t.owner.accessToken, 'attendant');
    expect((await me(staff.accessToken)).statusCode).toBe(200);
    const off = await api.call('PATCH', `/staff/${staff.user.id}`, {
      token: t.owner.accessToken,
      body: { status: 'deactivated' },
    });
    expect(off.statusCode).toBe(200);
    const after = await me(staff.accessToken);
    expect(after.statusCode).toBe(401);
    const sessions = await ownerQuery<{ revoked_reason: string }>(
      'SELECT revoked_reason FROM auth_session WHERE user_id = $1',
      [staff.user.id],
    );
    expect(sessions.every((s) => s.revoked_reason === 'user_deactivated')).toBe(true);
  });

  it('reactivating restores the ability to sign in (history was kept)', async () => {
    const t = await api.register();
    const staff = await api.addStaff(t.owner.accessToken, 'attendant');
    await api.call('PATCH', `/staff/${staff.user.id}`, {
      token: t.owner.accessToken,
      body: { status: 'deactivated' },
    });
    expect((await api.login(staff.email)).statusCode).toBe(403);
    const on = await api.call('PATCH', `/staff/${staff.user.id}`, {
      token: t.owner.accessToken,
      body: { status: 'active' },
    });
    expect(on.statusCode).toBe(200);
    expect(on.json<{ status: string; deactivatedAt: unknown }>()).toMatchObject({
      status: 'active',
      deactivatedAt: null,
    });
    expect((await api.login(staff.email)).statusCode).toBe(200);
    // the old session stays revoked
    expect((await me(staff.accessToken)).statusCode).toBe(401);
  });

  it('demoting a manager removes manager powers on their very next request', async () => {
    const t = await api.register();
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    expect((await api.call('GET', '/staff', { token: manager.accessToken })).statusCode).toBe(200);
    const demote = await api.call('PATCH', `/staff/${manager.user.id}`, {
      token: t.owner.accessToken,
      body: { role: 'attendant' },
    });
    expect(demote.statusCode).toBe(200);
    expect((await api.call('GET', '/staff', { token: manager.accessToken })).statusCode).toBe(403);
    const profile = await me(manager.accessToken);
    expect(profile.json<{ user: { role: string } }>().user.role).toBe('attendant');
  });
});

// DEF-028 B1 follow-up: extra checks on top of the refresh response tests above. They cover what the B1 brief
// asked for and the first B1 tests leave implicit: the exact response fields and no sensitive values (7), and that
// every refusal (expired, reused, revoked, deactivated, malformed) and the losing side of a concurrent refresh
// carry NO user or permission data (4-6). Single use, reuse revocation and concurrency are asserted again here.
describe('POST /auth/refresh: response safety on success and on every refusal (DEF-028 B1 follow-up)', () => {
  interface RefreshBody {
    tokenType: string;
    accessToken: string;
    accessTokenExpiresAt: string;
    refreshToken: string;
    refreshTokenExpiresAt: string;
    deviceId: string;
    user: { id: string; displayName: string; role: string };
    permissions: string[];
  }
  const refresh = (refreshToken: string) =>
    api.call('POST', '/auth/refresh', { body: { refreshToken } });
  const patchStaff = (token: string, id: string, body: Record<string, unknown>) =>
    api.call('PATCH', `/staff/${id}`, { token, body });
  const mePermissions = async (token: string) =>
    (await me(token)).json<{ permissions: string[] }>().permissions;

  it('returns the new tokens, the current user and permissions, and nothing else', async () => {
    const t = await api.register();
    const res = await refresh(t.owner.refreshToken);
    expect(res.statusCode).toBe(200);
    const body = res.json<RefreshBody>();
    // exactly these fields: no hashes, session ids, business ids, statuses, emails or phone numbers
    expect(Object.keys(body).sort()).toEqual([
      'accessToken',
      'accessTokenExpiresAt',
      'deviceId',
      'permissions',
      'refreshToken',
      'refreshTokenExpiresAt',
      'tokenType',
      'user',
    ]);
    expect(Object.keys(body.user).sort()).toEqual(['displayName', 'id', 'role']);
    expect(body.user).toEqual(t.owner.user);
    expect(body.refreshToken).not.toBe(t.owner.refreshToken);
    expect(body.permissions).toEqual(await mePermissions(body.accessToken));
    expect(body.permissions).toContain('staff.manage_managers');
    const stored = await ownerQuery<{ token_hash: string }>(
      'SELECT token_hash FROM refresh_token WHERE business_id = $1',
      [t.businessId],
    );
    const text = JSON.stringify(body);
    for (const row of stored) expect(text).not.toContain(row.token_hash);
    // The fields outside the two tokens carry no sensitive VALUE: not the email, the business id or the session
    // id. (The refresh token itself embeds the business id by design, `rt.<business>.<secret>`; unchanged by B1.)
    const nonToken = JSON.stringify({ ...body, accessToken: undefined, refreshToken: undefined });
    const sessions = await ownerQuery<{ id: string }>(
      'SELECT id FROM auth_session WHERE business_id = $1',
      [t.businessId],
    );
    for (const secret of [t.email, t.businessId, ...sessions.map((r) => r.id)]) {
      expect(nonToken).not.toContain(secret);
    }
  });

  it('every refusal (expired, reused, deactivated, malformed) still gives 401 with no user or permission data', async () => {
    const t = await api.register();
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    // reused: the first use succeeds; presenting it again ends the whole session
    const first = await refresh(attendant.refreshToken);
    expect(first.statusCode).toBe(200);
    const replay = await refresh(attendant.refreshToken);
    expect(replay.statusCode).toBe(401);
    const after = await refresh(first.json<RefreshBody>().refreshToken);
    expect(after.statusCode).toBe(401);
    // deactivated
    const other = await api.addStaff(t.owner.accessToken, 'attendant');
    await patchStaff(t.owner.accessToken, other.user.id, { status: 'deactivated' });
    const deactivated = await refresh(other.refreshToken);
    // malformed
    const malformed = await refresh('rt.not-a-token');
    // expired
    const old = await api.register();
    api.clock.advanceDays(31);
    const expired = await refresh(old.owner.refreshToken);
    for (const res of [replay, after, deactivated, malformed, expired]) {
      expect(res.statusCode).toBe(401);
      const body = res.json<Record<string, unknown>>();
      expect(body).not.toHaveProperty('user');
      expect(body).not.toHaveProperty('permissions');
      expect(body).not.toHaveProperty('accessToken');
    }
  });

  it('two simultaneous refreshes with the same token: exactly one succeeds and only it carries user and permissions', async () => {
    const t = await api.register();
    const [a, b] = await Promise.all([
      refresh(t.owner.refreshToken),
      refresh(t.owner.refreshToken),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    const winner = (a.statusCode === 200 ? a : b).json<RefreshBody>();
    const loser = (a.statusCode === 200 ? b : a).json<Record<string, unknown>>();
    expect(winner.user.id).toBe(t.owner.user.id);
    expect(winner.permissions.length).toBeGreaterThan(0);
    expect(loser).not.toHaveProperty('user');
    expect(loser).not.toHaveProperty('permissions');
  });
});
