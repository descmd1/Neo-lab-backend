import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../platform/config/config.js';
import type { Clock } from '../../platform/clock.js';
import { TOKEN_AUDIENCE, TOKEN_ISSUER, TokenService, type AccessClaims } from './token.service.js';

class FakeClock implements Clock {
  constructor(private ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
  advanceHours(h: number): void {
    this.ms += h * 3_600_000;
  }
}

const SECRET = 'unit-test-secret-that-is-at-least-32-chars!';
const TTL = 900;
const START = new Date('2026-03-01T10:00:00.000Z');

function make(secret = SECRET, clock = new FakeClock(START.getTime())) {
  const config = {
    auth: { jwtSecret: secret, accessTokenTtlSeconds: TTL },
  } as unknown as AppConfig;
  return { svc: new TokenService(config, clock), clock };
}

const claims = (): AccessClaims => ({
  userId: randomUUID(),
  businessId: randomUUID(),
  sessionId: randomUUID(),
  deviceId: randomUUID(),
});

const key = (s = SECRET) => new TextEncoder().encode(s);
const nowSeconds = () => Math.floor(START.getTime() / 1000);

/** Signs an arbitrary payload so tests can build tokens the service itself would never issue. */
async function forge(
  payload: Record<string, unknown>,
  opts: {
    alg?: string;
    secret?: string;
    iss?: string | null;
    aud?: string | null;
    sub?: string | null;
    exp?: number | null;
    iat?: number | null;
  } = {},
): Promise<string> {
  const jwt = new SignJWT(payload).setProtectedHeader({ alg: opts.alg ?? 'HS256' });
  if (opts.sub !== null) jwt.setSubject(opts.sub ?? randomUUID());
  if (opts.iss !== null) jwt.setIssuer(opts.iss ?? TOKEN_ISSUER);
  if (opts.aud !== null) jwt.setAudience(opts.aud ?? TOKEN_AUDIENCE);
  if (opts.iat !== null) jwt.setIssuedAt(opts.iat ?? nowSeconds());
  if (opts.exp !== null) jwt.setExpirationTime(opts.exp ?? nowSeconds() + TTL);
  return jwt.sign(key(opts.secret));
}

const good = () => ({ bid: randomUUID(), sid: randomUUID(), did: randomUUID() });

describe('TokenService.issue / verify', () => {
  it('round-trips the four identifiers and reports the expiry', async () => {
    const { svc } = make();
    const c = claims();
    const issued = await svc.issue(c);
    expect(issued.expiresAt.getTime()).toBe(START.getTime() + TTL * 1000);
    expect(await svc.verify(issued.token)).toEqual(c);
  });

  it('carries no role or permission claim (authorisation is read from the database)', async () => {
    const { svc } = make();
    const { token } = await svc.issue(claims());
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual([
      'aud',
      'bid',
      'did',
      'exp',
      'iat',
      'iss',
      'jti',
      'sid',
      'sub',
    ]);
    expect(payload).not.toHaveProperty('role');
    expect(payload.iss).toBe(TOKEN_ISSUER);
    expect(payload.aud).toBe(TOKEN_AUDIENCE);
  });

  it('gives every token a distinct jti', async () => {
    const { svc } = make();
    const c = claims();
    const [a, b] = await Promise.all([svc.issue(c), svc.issue(c)]);
    expect(a.token).not.toBe(b.token);
  });

  it('header is HS256 / JWT', async () => {
    const { svc } = make();
    const { token } = await svc.issue(claims());
    expect(
      JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')),
    ).toEqual({ alg: 'HS256', typ: 'JWT' });
  });
});

describe('expiry boundary (injected clock)', () => {
  it('is valid one second before expiry', async () => {
    const { svc, clock } = make();
    const { token } = await svc.issue(claims());
    clock.advanceSeconds(TTL - 1);
    expect(await svc.verify(token)).toBeDefined();
  });

  it('is rejected at the expiry instant (no clock tolerance)', async () => {
    const { svc, clock } = make();
    const { token } = await svc.issue(claims());
    clock.advanceSeconds(TTL);
    expect(await svc.verify(token)).toBeUndefined();
  });

  it('is rejected long after expiry', async () => {
    const { svc, clock } = make();
    const { token } = await svc.issue(claims());
    clock.advanceHours(24);
    expect(await svc.verify(token)).toBeUndefined();
  });
});

describe('forged and malformed tokens are all rejected', () => {
  const { svc } = make();

  it('rejects a token signed with another secret', async () => {
    expect(
      await svc.verify(
        await forge(good(), { secret: 'a-completely-different-secret-of-32-chars!!' }),
      ),
    ).toBeUndefined();
  });

  it('accepts the control token (so the rejections below are meaningful)', async () => {
    expect(await svc.verify(await forge(good()))).toBeDefined();
  });

  it('rejects alg=none, unsigned', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        ...good(),
        sub: randomUUID(),
        iss: TOKEN_ISSUER,
        aud: TOKEN_AUDIENCE,
        iat: nowSeconds(),
        exp: nowSeconds() + TTL,
      }),
    ).toString('base64url');
    expect(await svc.verify(`${header}.${body}.`)).toBeUndefined();
    expect(await svc.verify(`${header}.${body}`)).toBeUndefined();
  });

  it('rejects other HMAC algorithms even with the right secret (algorithm pinning)', async () => {
    expect(await svc.verify(await forge(good(), { alg: 'HS384' }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { alg: 'HS512' }))).toBeUndefined();
  });

  it('rejects a payload edited after signing', async () => {
    const token = await forge(good());
    const [h, , s] = token.split('.');
    const tampered = Buffer.from(
      JSON.stringify({
        ...good(),
        sub: randomUUID(),
        iss: TOKEN_ISSUER,
        aud: TOKEN_AUDIENCE,
        iat: nowSeconds(),
        exp: nowSeconds() + 99999,
      }),
    ).toString('base64url');
    expect(await svc.verify(`${h}.${tampered}.${s}`)).toBeUndefined();
  });

  it('rejects the wrong issuer, wrong audience, and missing issuer/audience', async () => {
    expect(await svc.verify(await forge(good(), { iss: 'someone-else' }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { aud: 'another-api' }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { iss: null }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { aud: null }))).toBeUndefined();
  });

  it('rejects a token with no expiry, no issued-at or no subject', async () => {
    expect(await svc.verify(await forge(good(), { exp: null }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { iat: null }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { sub: null }))).toBeUndefined();
  });

  it('rejects a token that is already expired when presented', async () => {
    expect(
      await svc.verify(await forge(good(), { iat: nowSeconds() - 2000, exp: nowSeconds() - 1000 })),
    ).toBeUndefined();
  });

  it.each(['bid', 'sid', 'did'] as const)('rejects a token missing %s', async (claim) => {
    const payload: Record<string, unknown> = good();
    Reflect.deleteProperty(payload, claim);
    expect(await svc.verify(await forge(payload))).toBeUndefined();
  });

  it.each(['bid', 'sid', 'did'] as const)('rejects a non-UUID or non-string %s', async (claim) => {
    for (const bad of ['not-a-uuid', '', 123, null, { x: 1 }, ['a']]) {
      expect(
        await svc.verify(await forge({ ...good(), [claim]: bad })),
        `${claim}=${JSON.stringify(bad)}`,
      ).toBeUndefined();
    }
  });

  it('rejects a non-UUID subject', async () => {
    expect(await svc.verify(await forge(good(), { sub: 'admin' }))).toBeUndefined();
    expect(await svc.verify(await forge(good(), { sub: '1 OR 1=1' }))).toBeUndefined();
  });

  it.each([
    ['empty', ''],
    ['one segment', 'abc'],
    ['two segments', 'abc.def'],
    ['four segments', 'a.b.c.d'],
    ['not base64', '!!!.@@@.###'],
    ['whitespace', '   '],
    ['bearer prefix left on', 'Bearer abc.def.ghi'],
    ['oversized', 'a'.repeat(5000)],
  ])('rejects %s without throwing', async (_label, token) => {
    await expect(svc.verify(token)).resolves.toBeUndefined();
  });
});
