import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api, type Tenant } from '../support/api.js';
import { BASE, provisionWebOperator } from '../support/operator-web.js';

/** D-078: the backend completion fixes, against real PostgreSQL. */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterAll(async () => {
  await api.close();
});

const statuses = (responses: { statusCode: number }[]): number[] =>
  responses.map((r) => r.statusCode).sort();
const count = (responses: { statusCode: number }[], status: number): number =>
  responses.filter((r) => r.statusCode === status).length;

async function sql<R extends object>(text: string, values: unknown[] = []): Promise<R[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<R>(text, values)).rows;
  } finally {
    await c.end();
  }
}

/** Signs a new staff member in with a session they can use (first password already chosen). */
const staff = (t: Tenant, role: 'manager' | 'attendant') => api.addStaff(t.owner.accessToken, role);

const product = (name: string) => {
  const id = randomUUID();
  return {
    id,
    name,
    category: 'Food',
    reorderLevelBase: 0,
    isFavourite: false,
    units: [
      {
        id: randomUUID(),
        name: 'piece',
        factor: 1,
        isBase: true,
        isDefaultSale: true,
        allowFraction: true,
        sellPriceMinor: 2000,
      },
    ],
  };
};
const create = (token: string, p: object, key: string = randomUUID()) =>
  api.call('POST', '/products', { token, body: p, headers: { 'idempotency-key': key } });

describe('parallel password guessing', () => {
  it('lets no more than the limit of parallel sign-ins test a password', async () => {
    const t = await api.register();
    const guesses = await Promise.all(
      Array.from({ length: 25 }, (_, i) => api.login(t.email, `wrong-password-${i}x`, '10.9.0.1')),
    );
    expect(count(guesses, 401)).toBe(5);
    expect(count(guesses, 429)).toBe(20);
    // the guesser is slowed, the owner elsewhere is not
    expect((await api.login(t.email, STRONG_PASSWORD, '10.9.0.2')).statusCode).toBe(200);
  });

  it('does not refuse a few correct sign-ins made at once', async () => {
    const t = await api.register();
    const all = await Promise.all(
      Array.from({ length: 4 }, () => api.login(t.email, STRONG_PASSWORD, '10.9.0.3')),
    );
    expect(statuses(all)).toEqual([200, 200, 200, 200]);
  });

  it('bounds parallel guesses at the current password', async () => {
    const t = await api.register();
    const guesses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api.call('POST', '/auth/change-password', {
          token: t.owner.accessToken,
          body: { currentPassword: `wrong-password-${i}x`, newPassword: 'another-long-phrase-7' },
        }),
      ),
    );
    expect(count(guesses, 400)).toBe(5);
    expect(count(guesses, 429)).toBe(15);
  });

  it('bounds parallel operator sign-in guesses', async () => {
    const op = await provisionWebOperator(api);
    const guesses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        api.call('POST', `${BASE}/auth/login`, {
          body: { email: op.email, password: `wrong-password-${i}x` },
          ip: '10.9.0.4',
        }),
      ),
    );
    expect(count(guesses, 401)).toBe(5);
    expect(count(guesses, 429)).toBe(15);
  });
});

describe('a temporary password cannot become the permanent one', () => {
  const temporary = 'temporary-phrase-2468';
  const chosen = 'my-own-long-phrase-1357';

  async function newStaff() {
    const t = await api.register();
    const email = uniqueEmail('temp');
    const made = await api.call('POST', '/staff', {
      token: t.owner.accessToken,
      body: { role: 'attendant', displayName: 'New Person', email, temporaryPassword: temporary },
    });
    expect(made.statusCode, made.body).toBe(201);
    const login = await api.login(email, temporary);
    return {
      t,
      email,
      id: made.json<{ id: string }>().id,
      token: login.json<{ accessToken: string }>().accessToken,
    };
  }

  it('refuses it at the forced first change, then accepts a different one', async () => {
    const s = await newStaff();
    const change = (newPassword: string) =>
      api.call('POST', '/auth/change-password', {
        token: s.token,
        body: { currentPassword: temporary, newPassword },
      });
    const same = await change(temporary);
    expect(same.statusCode).toBe(400);
    expect(same.json<{ details: { rule: string }[] }>().details[0]?.rule).toBe('sameAsCurrent');
    expect((await api.call('GET', '/products', { token: s.token })).statusCode).toBe(403);
    expect((await change(chosen)).statusCode).toBe(204);
    expect((await api.call('GET', '/products', { token: s.token })).statusCode).toBe(200);
  });

  it('refuses it through a reset code too, and leaves the code usable', async () => {
    const s = await newStaff();
    const issued = await api.call('POST', `/staff/${s.id}/reset-code`, {
      token: s.t.owner.accessToken,
    });
    const code = issued.json<{ code: string }>().code;
    const reset = (newPassword: string) =>
      api.call('POST', '/auth/reset-password', { body: { code, newPassword } });
    expect((await reset(temporary)).statusCode).toBe(400);
    expect((await reset(chosen)).statusCode).toBe(204);
  });

  /** the temporary password, spelt so that it looks the same */
  const lookalikes = {
    'full-width characters': Array.from(temporary)
      .map((c) => String.fromCodePoint((c.codePointAt(0) ?? 0) + 0xfee0))
      .join(''),
    'a Cyrillic letter': temporary.replace('e', '\u0435'),
    'a zero-width space': temporary.replace('-', '\u200b-'),
    'a non-breaking hyphen': temporary.replace('-', '\u2011'),
  };

  it('refuses a look-alike of it at the forced change and through a reset code', async () => {
    const s = await newStaff();
    const issued = await api.call('POST', `/staff/${s.id}/reset-code`, {
      token: s.t.owner.accessToken,
    });
    const code = issued.json<{ code: string }>().code;
    for (const [name, newPassword] of Object.entries(lookalikes)) {
      const changed = await api.call('POST', '/auth/change-password', {
        token: s.token,
        body: { currentPassword: temporary, newPassword },
      });
      const reset = await api.call('POST', '/auth/reset-password', {
        body: { code, newPassword },
      });
      for (const res of [changed, reset]) {
        expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
        expect(res.json<{ details: { rule: string }[] }>().details[0]?.rule).toBe('sameAsCurrent');
      }
    }
    // the current password typed in another form does not let the plain one through
    const swapped = await api.call('POST', '/auth/change-password', {
      token: s.token,
      body: { currentPassword: lookalikes['full-width characters'], newPassword: temporary },
    });
    expect(swapped.statusCode, swapped.body).toBe(400);
    // nothing changed: still the temporary password, still to be replaced
    expect((await api.call('GET', '/products', { token: s.token })).statusCode).toBe(403);
    const fresh = await api.call('POST', '/auth/change-password', {
      token: s.token,
      body: { currentPassword: temporary, newPassword: chosen },
    });
    expect(fresh.statusCode, fresh.body).toBe(204);
    expect((await api.login(s.email, chosen)).statusCode).toBe(200);
    expect((await api.login(s.email, temporary)).statusCode).toBe(401);
  });
});

describe('codes die with the authority that issued them', () => {
  async function shopWithManagerCodes() {
    const t = await api.register();
    const manager = await staff(t, 'manager');
    const attendant = await staff(t, 'attendant');
    const code = async (token: string, url: string, body?: object) =>
      (await api.call('POST', url, { token, ...(body ? { body } : {}) })).json<{ code: string }>()
        .code;
    return {
      t,
      manager,
      attendant,
      invite: await code(manager.accessToken, '/staff/invites', { role: 'attendant' }),
      ownersInvite: await code(t.owner.accessToken, '/staff/invites', { role: 'attendant' }),
      reset: await code(manager.accessToken, `/staff/${attendant.user.id}/reset-code`),
    };
  }
  const accept = (code: string) =>
    api.call('POST', '/auth/accept-invite', {
      body: {
        code,
        displayName: 'Back Again',
        email: uniqueEmail('back'),
        password: STRONG_PASSWORD,
      },
    });
  const reset = (code: string) =>
    api.call('POST', '/auth/reset-password', {
      body: { code, newPassword: 'a-brand-new-phrase-99' },
    });
  const patch = (t: Tenant, id: string, body: object) =>
    api.call('PATCH', `/staff/${id}`, { token: t.owner.accessToken, body });

  it.each([
    ['deactivated', { status: 'deactivated' }],
    ['made Staff again', { role: 'attendant' }],
  ])('a manager who is %s', async (_label, change) => {
    const s = await shopWithManagerCodes();
    const other = await shopWithManagerCodes();
    expect((await patch(s.t, s.manager.user.id, change)).statusCode).toBe(200);
    expect((await accept(s.invite)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await reset(s.reset)).statusCode).toBeGreaterThanOrEqual(400);
    const open = await sql(
      'SELECT id FROM invite WHERE created_by = $1 AND revoked_at IS NULL AND accepted_at IS NULL',
      [s.manager.user.id],
    );
    expect(open).toHaveLength(0);
    // the owner's code, and another business's manager's codes, still work
    expect((await accept(s.ownersInvite)).statusCode).toBe(201);
    expect((await accept(other.invite)).statusCode).toBe(201);
    expect((await reset(other.reset)).statusCode).toBe(204);
  });

  it('refuses codes left open by a manager deactivated before this rule existed', async () => {
    const s = await shopWithManagerCodes();
    // as older data would be: the person is off, their codes were never revoked
    await sql(`UPDATE app_user SET status = 'deactivated', deactivated_at = now() WHERE id = $1`, [
      s.manager.user.id,
    ]);
    expect((await accept(s.invite)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await reset(s.reset)).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('spends a deactivated person’s own reset code so reactivation does not revive it', async () => {
    const s = await shopWithManagerCodes();
    await patch(s.t, s.attendant.user.id, { status: 'deactivated' });
    await patch(s.t, s.attendant.user.id, { status: 'active' });
    expect((await reset(s.reset)).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('staff creation is rate limited', () => {
  it('per business and per address, counting taken identifiers too', async () => {
    const limited = await startApi({ env: { AUTH_MAX_ATTEMPTS_PER_IP: '3' } });
    try {
      const a = await limited.register();
      const b = await limited.register();
      const add = (t: Tenant, ip: string, email = uniqueEmail('s')) =>
        limited.call('POST', '/staff', {
          token: t.owner.accessToken,
          ip,
          body: {
            role: 'attendant',
            displayName: 'A Person',
            email,
            temporaryPassword: 'temporary-phrase-2468',
          },
        });
      expect((await add(a, '10.8.0.1')).statusCode).toBe(201);
      expect((await add(a, '10.8.0.1', a.email)).statusCode).toBe(409);
      expect((await add(a, '10.8.0.1')).statusCode).toBe(201);
      expect((await add(a, '10.8.0.2')).statusCode).toBe(429); // the business
      expect((await add(b, '10.8.0.1')).statusCode).toBe(429); // the address
      expect((await add(b, '10.8.0.3')).statusCode).toBe(201);
    } finally {
      await limited.close();
    }
  });
});

describe('Idempotency-Key reuse', () => {
  it('repeats quietly for the same request and refuses anything else', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const key = randomUUID();
    const first = product('Garri');
    expect((await create(token, first, key)).statusCode).toBe(204);
    expect((await create(token, first, key)).statusCode).toBe(204);
    const other = await create(token, product('Beans'), key);
    expect(other.statusCode).toBe(409);
    expect(other.json<{ code: string }>().code).toBe('idempotency_conflict');
    const elsewhere = await api.call('PATCH', `/products/${first.id}`, {
      token,
      body: { name: 'Gari' },
      headers: { 'idempotency-key': key },
    });
    expect(elsewhere.statusCode).toBe(409);
    expect(await sql('SELECT name FROM product WHERE business_id = $1', [t.businessId])).toEqual([
      { name: 'Garri' },
    ]);
  });

  it('gives one success and one conflict to different requests racing on a key', async () => {
    const t = await api.register();
    const key = randomUUID();
    const both = await Promise.all([
      create(t.owner.accessToken, product('One'), key),
      create(t.owner.accessToken, product('Two'), key),
    ]);
    expect(statuses(both)).toEqual([204, 409]);
  });

  it('still honours a receipt written before content was recorded', async () => {
    const t = await api.register();
    const key = randomUUID();
    await sql(
      `INSERT INTO mutation_receipt (business_id, idempotency_key, kind, user_id)
       VALUES ($1, $2, 'product.create', $3)`,
      [t.businessId, key, t.owner.user.id],
    );
    expect((await create(t.owner.accessToken, product('Old'), key)).statusCode).toBe(204);
  });
});

describe('product names stay unique among live products', () => {
  const live = async (businessId: string, name: string): Promise<number> =>
    (
      await sql(
        `SELECT 1 FROM product
          WHERE business_id = $1 AND lower(name) = lower($2) AND archived_at IS NULL`,
        [businessId, name],
      )
    ).length;

  it('when the same name arrives through several routes at once', async () => {
    const t = await api.register();
    const token = t.owner.accessToken;
    const template = (await api.call('GET', '/catalogue/templates', { token })).json<
      { key: string; name: string }[]
    >()[0] ?? { key: '', name: '' };
    const name = template.name;
    await Promise.all([
      create(token, product(name)),
      create(token, product(name.toUpperCase())),
      api.call('POST', '/products/bulk', { token, body: { products: [product(name)] } }),
      api.call('POST', '/products/from-catalogue', {
        token,
        body: {
          items: [
            {
              id: randomUUID(),
              templateKey: template.key,
              reorderLevelBase: 0,
              isFavourite: false,
            },
          ],
        },
      }),
    ]);
    expect(await live(t.businessId, name)).toBe(1);
  });

  it('on create, rename and restore, per business, and not for archived names', async () => {
    const t = await api.register();
    const other = await api.register();
    const token = t.owner.accessToken;
    const [rice, beans] = [product('Rice'), product('Beans')];
    await create(token, rice);
    await create(token, beans);
    expect((await create(other.owner.accessToken, product('Rice'))).statusCode).toBe(204);
    const rename = (id: string, name: string) =>
      api.call('PATCH', `/products/${id}`, { token, body: { name } });
    expect((await rename(beans.id, 'RICE')).statusCode).toBe(409);
    expect((await rename(rice.id, 'RICE')).statusCode).toBe(204);
    await api.call('DELETE', `/products/${rice.id}`, { token });
    expect((await create(token, product('Rice'))).statusCode).toBe(204);
    const restore = await api.call('POST', `/products/${rice.id}/restore`, { token });
    expect(restore.statusCode).toBe(409);
    expect(await live(t.businessId, 'Rice')).toBe(1);
  });
});

describe('sale totals', () => {
  it('accepts the price as charged and refuses a total that does not follow from it', async () => {
    const t = await api.register();
    const p = product('Palm oil');
    await create(t.owner.accessToken, p);
    const attendant = await staff(t, 'attendant');
    const sale = (unitPriceMinor: number, qty: number, totalMinor: number) => ({
      id: randomUUID(),
      type: 'sale',
      productId: p.id,
      occurredAt: new Date().toISOString(),
      payload: { unitId: p.units[0]?.id, qty, qtyBase: qty, unitPriceMinor, totalMinor },
    });
    const events = [sale(2000, 2, 4000), sale(1500, 2, 3000), sale(2000, 2, 0)];
    const res = await api.call('POST', '/sync/events', {
      token: attendant.accessToken,
      body: { deviceId: attendant.deviceId, events },
    });
    const out = res.json<{ accepted: string[]; rejected: { id: string; code: string }[] }>();
    expect(out.accepted).toEqual([events[0]?.id, events[1]?.id]);
    expect(out.rejected).toEqual([expect.objectContaining({ id: events[2]?.id })]);
  });
});
