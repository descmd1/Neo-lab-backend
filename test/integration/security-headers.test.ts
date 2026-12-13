import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, type Api } from '../support/api.js';

/**
 * Prompt 9, Group 1: HTTP security headers and CORS, through the real application.
 *
 * Values were read from the running application first (see the Prompt 9 completion report), then
 * pinned here, so these tests describe what the API really sends. HSTS only has an effect when the
 * browser reached the API over HTTPS; behind a proxy that ends TLS the header is still sent.
 */
const ALLOWED_ORIGIN = 'https://app.example.test';

let prod: Api; // docs off, as in staging and production
let dev: Api; // docs on, the default outside staging and production
let token: string; // an Owner of the `prod` app
let devToken: string; // an Owner of the `dev` app (a separate database)
let email: string;
beforeAll(async () => {
  prod = await startApi({ env: { ENABLE_API_DOCS: 'false', CORS_ORIGINS: ALLOWED_ORIGIN } });
  dev = await startApi({ env: { ENABLE_API_DOCS: 'true', CORS_ORIGINS: ALLOWED_ORIGIN } });
  const t = await prod.register();
  token = t.owner.accessToken;
  email = t.email;
  devToken = (await dev.register()).owner.accessToken;
});
afterAll(async () => {
  await prod.close();
  await dev.close();
});

type Headers = Record<string, string | string[] | number | undefined>;
const text = (h: Headers, name: string): string => {
  const v = h[name];
  return Array.isArray(v) ? v.join(', ') : String(v ?? '');
};

/** the four kinds of response every client can meet */
async function responses(
  api: Api,
  bearer: string,
): Promise<Record<string, { status: number; headers: Headers }>> {
  const out: Record<string, { status: number; headers: Headers }> = {};
  const record = (name: string, r: { statusCode: number; headers: Headers }) => {
    out[name] = { status: r.statusCode, headers: r.headers };
  };
  record('health (public)', await api.call('GET', '/health'));
  record('authenticated JSON', await api.call('GET', '/me', { token: bearer }));
  record('401 error', await api.call('GET', '/me'));
  record('404 error', await api.call('GET', '/no-such-route'));
  return out;
}

describe('security headers on every kind of response', () => {
  it.each([
    ['production-like (docs off)', () => prod, () => token],
    ['development-like (docs on)', () => dev, () => devToken],
  ])(
    '%s: the helmet set is present and nothing identifies the framework',
    async (_n, api, bearer) => {
      const all = await responses(api(), bearer());
      expect(Object.keys(all)).toHaveLength(4);
      expect(all['authenticated JSON']?.status).toBe(200);
      expect(all['401 error']?.status).toBe(401);
      expect(all['404 error']?.status).toBe(404);
      for (const [name, r] of Object.entries(all)) {
        const h = r.headers;
        const hsts = text(h, 'strict-transport-security');
        const maxAge = Number(/max-age=(\d+)/.exec(hsts)?.[1] ?? '0');
        expect(maxAge, `${name}: HSTS max-age`).toBeGreaterThanOrEqual(15_552_000); // 180 days
        expect(hsts, `${name}: HSTS includeSubDomains`).toContain('includeSubDomains');
        expect(h['x-content-type-options'], name).toBe('nosniff');
        expect(h['x-frame-options'], name).toBe('SAMEORIGIN');
        expect(h['referrer-policy'], name).toBe('no-referrer');
        expect(h['cross-origin-opener-policy'], name).toBe('same-origin');
        expect(h['cross-origin-resource-policy'], name).toBe('same-origin');
        expect(h['x-permitted-cross-domain-policies'], name).toBe('none');
        expect(h['x-powered-by'], name).toBeUndefined();
        expect(h['server'], name).toBeUndefined();
        expect(h['x-request-id'], name).toBeDefined();
      }
    },
  );

  it('sends a content security policy when docs are off, and not when docs are on', async () => {
    for (const [name, r] of Object.entries(await responses(prod, token))) {
      expect(text(r.headers, 'content-security-policy'), name).toContain("default-src 'self'");
      expect(text(r.headers, 'content-security-policy'), name).toContain("frame-ancestors 'self'");
    }
    for (const [name, r] of Object.entries(await responses(dev, devToken))) {
      expect(r.headers['content-security-policy'], name).toBeUndefined();
    }
  });
});

describe('CORS', () => {
  it('echoes only the configured origin and exposes the request id', async () => {
    const ok = await prod.call('GET', '/health', { headers: { origin: ALLOWED_ORIGIN } });
    expect(ok.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(text(ok.headers, 'access-control-expose-headers')).toContain('x-request-id');
    for (const origin of ['https://evil.example', 'http://app.example.test', 'null']) {
      const bad = await prod.call('GET', '/health', { headers: { origin } });
      expect(bad.headers['access-control-allow-origin'], origin).toBeUndefined();
    }
    // no Origin header (a server-to-server call or the same origin): no CORS header at all
    const none = await prod.call('GET', '/health');
    expect(none.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers a preflight with the listed methods only, and refuses credentials-style wildcards', async () => {
    const pre = await prod.app.inject({
      method: 'OPTIONS',
      url: '/stock',
      headers: { origin: ALLOWED_ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(text(pre.headers, 'access-control-allow-methods')).toBe(
      'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    expect(pre.headers['access-control-allow-origin']).not.toBe('*');
    const bad = await prod.app.inject({
      method: 'OPTIONS',
      url: '/stock',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows no cross-origin caller at all when no origin is configured', async () => {
    const none = await startApi({ env: { ENABLE_API_DOCS: 'false' } });
    try {
      const r = await none.call('GET', '/health', { headers: { origin: ALLOWED_ORIGIN } });
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await none.close();
    }
  });
});

/**
 * Cache-Control. DECISION D-P9-3 IS OPEN: whether to send `Cache-Control: no-store` on sign-in,
 * refresh, registration, invite and reset responses (and possibly all authenticated JSON) has not
 * been decided, so no production code was changed. These tests PIN TODAY'S BEHAVIOUR so that any
 * later change is deliberate. If D-P9-3 is approved, change the expectations below in the same
 * commit as the code.
 */
describe('Cache-Control (current behaviour, decision D-P9-3 open)', () => {
  it('token-bearing and authenticated JSON responses carry no Cache-Control header today', async () => {
    const login = await prod.login(email);
    expect(login.statusCode).toBe(200);
    expect(login.json<{ refreshToken?: string }>().refreshToken).toBeDefined();
    expect(login.headers['cache-control']).toBeUndefined();
    const me = await prod.call('GET', '/me', { token });
    expect(me.headers['cache-control']).toBeUndefined();
  });

  it('the CSV export is already no-store', async () => {
    const res = await prod.call('GET', '/reports/export.csv?kind=stock', { token });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
