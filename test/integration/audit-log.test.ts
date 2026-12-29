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

/**
 * D-076: tenant isolation and role limits of the audit log, under real traffic in two businesses at once. The database
 * row-level-security tests (isolation.test.ts) prove the tables; this proves the endpoint: every query shape, every
 * category and page size, and an attempt to name another business all return only the caller's own rows.
 */
describe('the audit log never crosses a business boundary', () => {
  const TEMP = 'temporary pass word 4821';

  async function activity(owner: Tenant, tag: string) {
    const manager = await api.addStaff(owner.owner.accessToken, 'manager');
    const attendant = await api.addStaff(owner.owner.accessToken, 'attendant');
    // staff created directly (audited), a manager refused when adding a manager (denied, audited), a failed sign-in
    const created = await api.call('POST', '/staff', {
      token: owner.owner.accessToken,
      body: {
        role: 'attendant',
        displayName: `Person ${tag}`,
        email: uniqueEmail(tag),
        temporaryPassword: TEMP,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const denied = await api.call('POST', '/staff', {
      token: manager.accessToken,
      body: {
        role: 'manager',
        displayName: `Denied ${tag}`,
        email: uniqueEmail(tag),
        temporaryPassword: TEMP,
      },
    });
    expect(denied.statusCode).toBe(403);
    expect((await api.login(owner.email, 'not the password at all', ip())).statusCode).toBe(401);
    return { manager, attendant, person: created.json<{ id: string }>().id };
  }

  async function everything(token: string): Promise<Entry[]> {
    const out: Entry[] = [];
    for (let page = 1; ; page++) {
      const p = await audit(token, `?pageSize=100&page=${page}`);
      out.push(...p.entries);
      if (out.length >= p.total || p.entries.length === 0) return out;
    }
  }

  it('each business sees its own rows only, whatever the query', async () => {
    const a = await api.register();
    const b = await api.register();
    const actA = await activity(a, 'alpha');
    const actB = await activity(b, 'bravo');

    const rowsA = await everything(a.owner.accessToken);
    const rowsB = await everything(b.owner.accessToken);
    expect(rowsA.length).toBeGreaterThan(3);
    expect(rowsB.length).toBeGreaterThan(3);
    const idsA = new Set(rowsA.map((e) => e.id));
    expect(rowsB.some((e) => idsA.has(e.id))).toBe(false);

    // nothing of B's people appears anywhere in A's rows, and the other way round
    const textA = JSON.stringify(rowsA);
    const textB = JSON.stringify(rowsB);
    for (const id of [actB.manager.user.id, actB.attendant.user.id, actB.person]) {
      expect(textA).not.toContain(id);
    }
    for (const id of [actA.manager.user.id, actA.attendant.user.id, actA.person]) {
      expect(textB).not.toContain(id);
    }
    expect(textA).not.toContain('bravo');
    expect(textB).not.toContain('alpha');

    // every category filter stays inside the business, for the Owner and for an admin
    for (const token of [a.owner.accessToken, actA.manager.accessToken]) {
      for (const category of ['access', 'staff']) {
        const page = await audit(token, `?category=${category}&pageSize=100`);
        expect(page.entries.every((e) => !textB.includes(e.id))).toBe(true);
      }
    }
    // the manager's refused attempt to add a manager is in A's log only
    expect(rowsA.some((e) => e.outcome === 'denied')).toBe(true);
    expect(rowsB.some((e) => e.outcome === 'denied' && e.actor?.id === actA.manager.user.id)).toBe(
      false,
    );
  });

  it('naming another business in the query changes nothing', async () => {
    const a = await api.register();
    const b = await api.register();
    await activity(b, 'charlie');
    const own = await audit(a.owner.accessToken, '?pageSize=100');
    for (const q of [
      `?businessId=${b.businessId}`,
      `?business_id=${b.businessId}&pageSize=100`,
      `?actorId=${b.owner.user.id}`,
    ]) {
      const res = await api.call('GET', `/audit${q}`, { token: a.owner.accessToken });
      if (res.statusCode === 200) {
        const page = res.json<Page>();
        expect(JSON.stringify(page.entries), q).not.toContain(b.businessId);
        expect(JSON.stringify(page.entries), q).not.toContain(b.owner.user.id);
        expect(page.total, q).toBe(own.total);
      } else {
        expect(res.statusCode, q).toBe(400); // an unknown parameter is refused, which is also safe
      }
    }
  });

  it('an attendant, and a manager demoted to attendant, are refused without any rows in the body', async () => {
    const a = await api.register();
    await activity(a, 'delta');
    const attendant = await api.addStaff(a.owner.accessToken, 'attendant');
    const refused = await api.call('GET', '/audit', { token: attendant.accessToken });
    expect(refused.statusCode).toBe(403);
    expect(refused.body).not.toContain('entries');

    const m = await api.addStaff(a.owner.accessToken, 'manager');
    expect((await api.call('GET', '/audit', { token: m.accessToken })).statusCode).toBe(200);
    await api.call('PATCH', `/staff/${m.user.id}`, {
      token: a.owner.accessToken,
      body: { role: 'attendant' },
    });
    const after = await api.call('GET', '/audit', { token: m.accessToken });
    expect(after.statusCode).toBe(403);
    expect(after.body).not.toContain('entries');
  });

  it('the log cannot be edited through the API: there is no write route for it', async () => {
    const a = await api.register();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const res = await api.call(method, '/audit', { token: a.owner.accessToken, body: {} });
      expect([404, 405], method).toContain(res.statusCode);
    }
  });
});
