import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api, type Tenant } from '../support/api.js';

/**
 * The audit log (GET /audit): sign-ins, failed sign-ins on known accounts, sign-outs and catalogue
 * changes are recorded exactly once, with the right person and outcome, in the right business; and
 * only owners and admins (managers) can read it.
 */
let api: Api;
let t: Tenant;
let n = 0;
beforeAll(async () => {
  api = await startApi();
  t = await api.register();
});
afterAll(async () => {
  await api.close();
});

interface Entry {
  id: string;
  at: string;
  action: string;
  outcome: 'success' | 'denied';
  actor: { id: string; name: string } | null;
  target: { id: string; name: string } | null;
  details: Record<string, string | number | boolean | null>;
}
interface Page {
  entries: Entry[];
  page: number;
  pageSize: number;
  total: number;
}

/** A distinct address per call, so the per-address sign-in limits never interfere. */
const ip = () => `10.9.${Math.floor(++n / 250)}.${(n % 250) + 1}`;

const audit = async (token: string, query = ''): Promise<Page> => {
  const res = await api.call('GET', `/audit${query}`, { token });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Page>();
};

const withKey = (key: string) => ({ 'idempotency-key': key });

describe('what is recorded', () => {
  it('a sign-in, a failed sign-in on a known account, and a sign-out, each once', async () => {
    const before = (await audit(t.owner.accessToken, '?category=access')).total;

    expect((await api.login(t.email, 'definitely not the password', ip())).statusCode).toBe(401);
    const ok = await api.login(t.email, STRONG_PASSWORD, ip());
    expect(ok.statusCode).toBe(200);
    const refresh = ok.json<{ refreshToken: string }>().refreshToken;
    // an unknown email has no business, so it is recorded nowhere (and reveals nothing)
    expect((await api.login(uniqueEmail('nobody'), STRONG_PASSWORD, ip())).statusCode).toBe(401);

    expect(
      (await api.call('POST', '/auth/logout', { body: { refreshToken: refresh }, ip: ip() }))
        .statusCode,
    ).toBe(204);
    // signing out the same session again records nothing more
    await api.call('POST', '/auth/logout', { body: { refreshToken: refresh }, ip: ip() });

    const page = await audit(t.owner.accessToken, '?category=access');
    expect(page.total).toBe(before + 3);
    const recent = page.entries.slice(0, 3);
    const out = recent.find((e) => e.action === 'auth.signed_out');
    const inn = recent.find((e) => e.action === 'auth.signed_in');
    const failed = recent.find((e) => e.action === 'auth.sign_in_failed');
    expect(out).toMatchObject({
      action: 'auth.signed_out',
      outcome: 'success',
      actor: { id: t.owner.user.id },
    });
    expect(inn).toMatchObject({
      action: 'auth.signed_in',
      outcome: 'success',
      details: { via: 'email' },
    });
    expect(failed).toMatchObject({
      action: 'auth.sign_in_failed',
      outcome: 'denied',
      actor: null,
      target: { id: t.owner.user.id, name: 'Ada Okafor' },
      details: { reason: 'bad_password' },
    });
    // never the identifier or the password
    expect(JSON.stringify(page)).not.toMatch(/definitely not|@example/);
  });

  it('product create, update, units and delete are recorded once each, even when a change is sent twice', async () => {
    const id = randomUUID();
    const unit = randomUUID();
    const product = {
      id,
      name: 'Audit Garri',
      category: '',
      reorderLevelBase: 0,
      isFavourite: false,
      units: [
        { id: unit, name: 'kg', factor: 1, isBase: true, isDefaultSale: true, allowFraction: true },
      ],
    };
    const createKey = randomUUID();
    for (let i = 0; i < 2; i++) {
      const res = await api.call('POST', '/products', {
        token: t.owner.accessToken,
        body: product,
        headers: withKey(createKey),
      });
      expect(res.statusCode, res.body).toBe(204);
    }
    expect(
      (
        await api.call('PATCH', `/products/${id}`, {
          token: t.owner.accessToken,
          body: { name: 'Audit Garri (white)', isFavourite: true },
          headers: withKey(randomUUID()),
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await api.call('DELETE', `/products/${id}`, {
          token: t.owner.accessToken,
          headers: withKey(randomUUID()),
        })
      ).statusCode,
    ).toBe(204);

    const mine = (await audit(t.owner.accessToken, '?category=catalogue')).entries.filter(
      (e) => e.details.productId === id,
    );
    // the test clock is frozen, so entries written in the same instant have no order: compare sets
    expect(mine.map((e) => e.action).sort()).toEqual([
      'product.created',
      'product.deleted',
      'product.updated',
    ]);
    expect(mine.find((e) => e.action === 'product.updated')?.details).toEqual({
      productId: id,
      fields: 'isFavourite,name',
    });
    expect(mine.every((e) => e.actor?.id === t.owner.user.id && e.outcome === 'success')).toBe(
      true,
    );
  });
});

describe('who can read it', () => {
  it('owner and admin (manager) can; staff (attendant) cannot; another business sees only its own', async () => {
    const manager = await api.addStaff(t.owner.accessToken, 'manager');
    const attendant = await api.addStaff(t.owner.accessToken, 'attendant');
    expect((await api.call('GET', '/audit', { token: manager.accessToken })).statusCode).toBe(200);
    expect((await api.call('GET', '/audit', { token: attendant.accessToken })).statusCode).toBe(
      403,
    );

    const other = await api.register();
    const theirs = await audit(other.owner.accessToken);
    const ours = new Set(
      (await audit(t.owner.accessToken, '?pageSize=100')).entries.map((e) => e.id),
    );
    expect(theirs.entries.some((e) => ours.has(e.id))).toBe(false);
    expect(theirs.entries.map((e) => e.action)).toContain('business.registered');
  });

  it('pages newest first and refuses a bad page size or category (400)', async () => {
    const p1 = await audit(t.owner.accessToken, '?pageSize=2&page=1');
    const p2 = await audit(t.owner.accessToken, '?pageSize=2&page=2');
    expect(p1.entries).toHaveLength(2);
    expect((p1.entries[1]?.at ?? '') >= (p2.entries[0]?.at ?? '')).toBe(true);
    expect(
      (await api.call('GET', '/audit?pageSize=500', { token: t.owner.accessToken })).statusCode,
    ).toBe(400);
    expect(
      (await api.call('GET', '/audit?category=nope', { token: t.owner.accessToken })).statusCode,
    ).toBe(400);
  });
});
