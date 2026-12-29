import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api } from '../support/api.js';

/**
 * Sign in with Google (D-091). Tokens are signed with a test key served from a local key endpoint,
 * so the real verification runs: signature, issuer, audience, expiry and verified email.
 */
const CLIENT_ID = '1234-test.apps.googleusercontent.com';
let api: Api;
let keys: Server;
let signingKey: CryptoKey;
let otherKey: CryptoKey;
let n = 0;
const ip = () => `10.77.${Math.floor(++n / 250)}.${(n % 250) + 1}`;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk: JWK = {
    ...(await exportJWK(pair.publicKey)),
    kid: 'test-key',
    alg: 'RS256',
    use: 'sig',
  };
  keys = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => keys.listen(0, '127.0.0.1', resolve));
  const port = (keys.address() as AddressInfo).port;
  api = await startApi({
    env: { GOOGLE_CLIENT_IDS: CLIENT_ID, GOOGLE_JWKS_URL: `http://127.0.0.1:${port}/certs` },
  });
});
afterAll(async () => {
  await api.close();
  await new Promise((resolve) => keys.close(resolve));
});

interface Claims {
  email?: string;
  email_verified?: boolean;
  name?: string;
  aud?: string;
  iss?: string;
  expiresInSeconds?: number;
  key?: CryptoKey;
}
async function googleToken(c: Claims = {}): Promise<string> {
  const now = Math.floor(api.clock.now().getTime() / 1000);
  return new SignJWT({
    email: c.email ?? uniqueEmail('g'),
    email_verified: c.email_verified ?? true,
    ...(c.name === undefined ? {} : { name: c.name }),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(c.iss ?? 'https://accounts.google.com')
    .setAudience(c.aud ?? CLIENT_ID)
    .setSubject(`sub-${String(++n)}`)
    .setIssuedAt(now)
    .setExpirationTime(now + (c.expiresInSeconds ?? 3600))
    .sign(c.key ?? signingKey);
}

const signIn = async (idToken: string) =>
  api.call('POST', '/auth/google', { body: { idToken }, ip: ip() });
const register = async (idToken: string, businessName = 'Google Foods') =>
  api.call('POST', '/auth/google/register', {
    body: { idToken, businessName, currency: 'NGN', timezone: 'Africa/Lagos' },
    ip: ip(),
  });

describe('sign up with Google', () => {
  it('an unknown email gets 404 at sign-in; registering creates the business with a Google-named owner', async () => {
    const email = uniqueEmail('new');
    const unknown = await signIn(await googleToken({ email }));
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ code: 'not_found' });

    const created = await register(
      await googleToken({ email, name: 'Ngozi Okafor' }),
      'Ngozi Stores',
    );
    expect(created.statusCode, created.body).toBe(201);
    const body = created.json<{
      accessToken: string;
      user: { role: string; displayName: string };
      business: { name: string };
    }>();
    expect(body.user).toMatchObject({ role: 'owner', displayName: 'Ngozi Okafor' });
    expect(body.business.name).toBe('Ngozi Stores');

    // later: Google signs the same person in; there is no password to sign in with
    const again = await signIn(await googleToken({ email }));
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json<{ user: { role: string } }>().user.role).toBe('owner');

    // the audit log says how
    const audit = await api.call('GET', '/audit?pageSize=100', { token: body.accessToken });
    const actions = audit.json<{
      entries: Array<{ action: string; details: Record<string, unknown> }>;
    }>().entries;
    expect(actions.find((e) => e.action === 'business.registered')?.details.via).toBe('google');
    expect(actions.find((e) => e.action === 'auth.signed_in')?.details.via).toBe('google');
  });

  it('registering an email that already has an account is refused (409)', async () => {
    const t = await api.register();
    const res = await register(await googleToken({ email: t.email }));
    expect(res.statusCode).toBe(409);
  });

  it('uses the email name when Google gives no name', async () => {
    const email = uniqueEmail('noname');
    const res = await register(await googleToken({ email }));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json<{ user: { displayName: string } }>().user.displayName).toBe(
      email.split('@')[0],
    );
  });
});

describe('sign in with Google links by verified email', () => {
  it('signs in an owner who signed up with a password; the password keeps working', async () => {
    const t = await api.register();
    const res = await signIn(await googleToken({ email: t.email.toUpperCase() }));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json<{ user: { id: string } }>().user.id).toBe(t.owner.user.id);
    expect((await api.login(t.email, STRONG_PASSWORD, ip())).statusCode).toBe(200);
  });

  it('staff with a temporary password skip choosing one; the temporary password stops working', async () => {
    const t = await api.register();
    const email = uniqueEmail('staff');
    const temp = 'temporary pass word 9137';
    const created = await api.call('POST', '/staff', {
      token: t.owner.accessToken,
      body: { role: 'attendant', displayName: 'Tolu', email, temporaryPassword: temp },
    });
    expect(created.statusCode, created.body).toBe(201);

    const res = await signIn(await googleToken({ email }));
    expect(res.statusCode, res.body).toBe(200);
    const s = res.json<{ accessToken: string; user: { role: string } }>();
    expect(s.user.role).toBe('attendant');
    // not held at the "choose your password" step
    const me = await api.call('GET', '/me', { token: s.accessToken });
    expect(me.statusCode, me.body).toBe(200);
    expect((await api.login(email, temp, ip())).statusCode).toBe(401);
  });

  it('a deactivated account is refused (403) and the attempt is audited', async () => {
    const t = await api.register();
    const email = uniqueEmail('gone');
    const created = await api.call('POST', '/staff', {
      token: t.owner.accessToken,
      body: {
        role: 'attendant',
        displayName: 'Gone',
        email,
        temporaryPassword: 'temporary pass word 5521',
      },
    });
    const id = created.json<{ id: string }>().id;
    const off = await api.call('PATCH', `/staff/${id}`, {
      token: t.owner.accessToken,
      body: { status: 'deactivated' },
    });
    expect(off.statusCode, off.body).toBe(200);

    const res = await signIn(await googleToken({ email }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'account_deactivated' });
    const audit = await api.call('GET', '/audit?category=access&pageSize=100', {
      token: t.owner.accessToken,
    });
    const failed = audit
      .json<{ entries: Array<{ action: string; target: { id: string } | null }> }>()
      .entries.filter((e) => e.action === 'auth.sign_in_failed' && e.target?.id === id);
    expect(failed).toHaveLength(1);
  });
});

describe('tokens that must be refused', () => {
  it.each([
    ['unverified email', { email_verified: false }],
    ['another app’s client id', { aud: 'someone-else.apps.googleusercontent.com' }],
    ['a different issuer', { iss: 'https://evil.example' }],
    ['expired', { expiresInSeconds: -300 }],
  ] as Array<[string, Claims]>)('%s → 401', async (_label, claims) => {
    const t = await api.register();
    const res = await signIn(await googleToken({ ...claims, email: t.email }));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_credentials' });
  });

  it('a token signed with a key Google does not publish → 401', async () => {
    const t = await api.register();
    const res = await signIn(await googleToken({ email: t.email, key: otherKey }));
    expect(res.statusCode).toBe(401);
  });

  it('garbage → 401; missing token → 400', async () => {
    expect((await signIn('not-a-token')).statusCode).toBe(401);
    expect((await api.call('POST', '/auth/google', { body: {}, ip: ip() })).statusCode).toBe(400);
  });
});

describe('not set up', () => {
  it('answers 503 when GOOGLE_CLIENT_IDS is unset', async () => {
    const plain = await startApi();
    try {
      const res = await plain.call('POST', '/auth/google', { body: { idToken: 'x.y.z' } });
      expect(res.statusCode).toBe(503);
    } finally {
      await plain.close();
    }
  });
});
