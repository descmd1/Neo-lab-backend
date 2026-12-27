import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { SessionService } from '../../src/modules/auth/session.service.js';
import { startApi, STRONG_PASSWORD, uniqueEmail, type Api, type Tenant } from '../support/api.js';

/**
 * D-085: a sign-in or password change that was checked against old credentials cannot complete once
 * a reset or deactivation has happened, and a temporary password stays refused for good.
 */
let api: Api;
beforeAll(async () => {
  api = await startApi();
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await api.close();
});

async function sql<R extends object>(text: string, values: unknown[] = []): Promise<R[]> {
  const c = await api.db.ownerClient();
  try {
    return (await c.query<R>(text, values)).rows;
  } finally {
    await c.end();
  }
}

/** A point the code under test stops at until the test lets it go on. */
function gate() {
  let reached!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  const opened = new Promise<void>((r) => (release = r));
  const pause = async () => {
    reached();
    await opened;
  };
  return { arrived, release, pause };
}

/** Stops the next check of `password` after it has succeeded, before anything is done with it. */
function pauseAfterVerifying(password: string) {
  const g = gate();
  const passwords = api.app.get(PasswordService);
  const verify = passwords.verify.bind(passwords);
  let armed = true;
  vi.spyOn(passwords, 'verify').mockImplementation(async (candidate, phc) => {
    const ok = await verify(candidate, phc);
    if (armed && ok && candidate === password) {
      armed = false;
      await g.pause();
    }
    return ok;
  });
  return g;
}

/** Resolves once a statement on this database is waiting for a row lock. */
async function someoneIsBlocked(): Promise<void> {
  await vi.waitFor(async () => {
    const [row] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    expect(row?.n).toBeGreaterThan(0);
  });
}

const liveSessions = async (userId: string): Promise<number> => {
  const [row] = await sql<{ n: number }>(
    'SELECT count(*)::int AS n FROM auth_session WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
  return row?.n ?? -1;
};

const member = async (t: Tenant) => {
  const s = await api.addStaff(t.owner.accessToken, 'attendant');
  await sql(
    "UPDATE auth_session SET revoked_at = created_at, revoked_reason = 'logout' WHERE user_id = $1",
    [s.user.id],
  );
  return s;
};

const issueCode = async (t: Tenant, userId: string): Promise<string> => {
  const res = await api.call('POST', `/staff/${userId}/reset-code`, { token: t.owner.accessToken });
  expect(res.statusCode).toBe(201);
  return res.json<{ code: string }>().code;
};
const reset = (code: string, newPassword: string) =>
  api.call('POST', '/auth/reset-password', { body: { code, newPassword } });
const setStatus = (t: Tenant, userId: string, status: 'active' | 'deactivated') =>
  api.call('PATCH', `/staff/${userId}`, { token: t.owner.accessToken, body: { status } });

describe('a sign-in that is overtaken', () => {
  it('by a password reset gets no session', async () => {
    const t = await api.register();
    const s = await member(t);
    const code = await issueCode(t, s.user.id);
    const paused = pauseAfterVerifying(STRONG_PASSWORD);

    const signingIn = api.login(s.email);
    await paused.arrived;
    expect((await reset(code, 'a-brand-new-passphrase')).statusCode).toBe(204);
    paused.release();

    const res = await signingIn;
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('invalid_credentials');
    expect(await liveSessions(s.user.id)).toBe(0);
    expect((await api.login(s.email, 'a-brand-new-passphrase')).statusCode).toBe(200);
  });

  it('by a deactivation gets no session, and reactivating brings none back', async () => {
    const t = await api.register();
    const s = await member(t);
    const paused = pauseAfterVerifying(STRONG_PASSWORD);

    const signingIn = api.login(s.email);
    await paused.arrived;
    expect((await setStatus(t, s.user.id, 'deactivated')).statusCode).toBe(200);
    paused.release();

    const res = await signingIn;
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('account_deactivated');
    expect((await setStatus(t, s.user.id, 'active')).statusCode).toBe(200);
    expect(await liveSessions(s.user.id)).toBe(0);
  });

  it.each(['reset', 'deactivation'] as const)(
    'that holds the lock first makes the %s wait, and its session is then revoked',
    async (what) => {
      const t = await api.register();
      const s = await member(t);
      const code = what === 'reset' ? await issueCode(t, s.user.id) : '';
      const g = gate();
      const sessions = api.app.get(SessionService);
      const start = sessions.start.bind(sessions);
      vi.spyOn(sessions, 'start').mockImplementationOnce(async (trx, input) => {
        await g.pause();
        return start(trx, input);
      });

      const signingIn = api.login(s.email);
      await g.arrived;
      const other =
        what === 'reset'
          ? reset(code, 'a-brand-new-passphrase')
          : setStatus(t, s.user.id, 'deactivated');
      const done = other.then((r) => r.statusCode);
      await someoneIsBlocked();
      g.release();

      expect((await signingIn).statusCode).toBe(200);
      expect(await done).toBe(what === 'reset' ? 204 : 200);
      expect(await liveSessions(s.user.id)).toBe(0);
    },
  );

  it('by a password change also cannot overwrite a reset', async () => {
    const t = await api.register();
    const s = await member(t);
    const token = (await api.login(s.email)).json<{ accessToken: string }>().accessToken;
    const code = await issueCode(t, s.user.id);
    const paused = pauseAfterVerifying(STRONG_PASSWORD);

    const changing = api.call('POST', '/auth/change-password', {
      token,
      body: { currentPassword: STRONG_PASSWORD, newPassword: 'chosen-by-the-old-session' },
    });
    const done = changing.then((r) => r);
    await paused.arrived;
    expect((await reset(code, 'a-brand-new-passphrase')).statusCode).toBe(204);
    paused.release();

    expect((await done).statusCode).toBe(400);
    expect((await api.login(s.email, 'a-brand-new-passphrase')).statusCode).toBe(200);
    expect((await api.login(s.email, 'chosen-by-the-old-session')).statusCode).toBe(401);
  });

  it('by nothing but another sign-in upgrading the hash still succeeds', async () => {
    const t = await api.register();
    const s = await member(t);
    const passwords = api.app.get(PasswordService);
    const paused = pauseAfterVerifying(STRONG_PASSWORD);

    const signingIn = api.login(s.email);
    await paused.arrived;
    await sql('UPDATE app_user SET password_hash = $2 WHERE id = $1', [
      s.user.id,
      await passwords.hash(STRONG_PASSWORD),
    ]);
    paused.release();
    expect((await signingIn).statusCode).toBe(200);
  });
});

describe('a deactivation during a reset', () => {
  it('waits for it instead of deadlocking', async () => {
    const t = await api.register();
    const s = await member(t);
    const code = await issueCode(t, s.user.id);
    const g = gate();
    const passwords = api.app.get(PasswordService);
    const hash = passwords.hash.bind(passwords);
    vi.spyOn(passwords, 'hash').mockImplementationOnce(async (p) => {
      await g.pause();
      return hash(p);
    });

    const resetting = reset(code, 'a-brand-new-passphrase').then((r) => r);
    await g.arrived;
    const deactivating = setStatus(t, s.user.id, 'deactivated').then((r) => r);
    await someoneIsBlocked();
    g.release();

    expect((await resetting).statusCode).toBe(204);
    expect((await deactivating).statusCode).toBe(200);
  });
});

describe('the temporary password stays refused', () => {
  const temporary = 'temporary-phrase-2468';
  const spellings = {
    'as it was typed': temporary,
    'with spaces around it': `  ${temporary}  `,
    'with a tab and a non-breaking space': `\t${temporary}\u00a0`,
    'with a Cyrillic letter': temporary.replace('e', '\u0435'),
    'with a zero-width space and a space': ` ${temporary.replace('-', '\u200b-')}`,
    'with a control character after it': `${temporary}\u0001`,
    'with a braille blank after it': `${temporary}\u2800`,
  };

  async function direct(t: Tenant, temporaryPassword = temporary) {
    const email = uniqueEmail('direct');
    const made = await api.call('POST', '/staff', {
      token: t.owner.accessToken,
      body: { role: 'attendant', displayName: 'New Person', email, temporaryPassword },
    });
    expect(made.statusCode).toBe(201);
    const res = await api.login(email, temporaryPassword);
    expect(res.statusCode).toBe(200);
    const token = res.json<{ accessToken: string }>().accessToken;
    const change = (currentPassword: string, newPassword: string) =>
      api.call('POST', '/auth/change-password', {
        token,
        body: { currentPassword, newPassword },
      });
    return { id: made.json<{ id: string }>().id, email, change };
  }

  const refused = (res: Awaited<ReturnType<Api['call']>>) => {
    expect(res.statusCode).toBe(400);
    expect(res.json<{ details: { rule: string }[] }>().details[0]?.rule).toBe('sameAsCurrent');
  };

  it.each(Object.entries(spellings))(
    'at the first change and ever after, %s',
    async (_name, spelt) => {
      const t = await api.register();
      const p = await direct(t);
      refused(await p.change(temporary, spelt));
      refused(await reset(await issueCode(t, p.id), spelt));
      expect((await p.change(temporary, 'my-first-own-passphrase')).statusCode).toBe(204);
      refused(await p.change('my-first-own-passphrase', spelt));
      refused(await reset(await issueCode(t, p.id), spelt));
      expect((await api.login(p.email, 'my-first-own-passphrase')).statusCode).toBe(200);
    },
  );

  it('after a reset replaced it', async () => {
    const t = await api.register();
    const p = await direct(t);
    expect((await reset(await issueCode(t, p.id), 'chosen-through-a-reset')).statusCode).toBe(204);
    refused(await reset(await issueCode(t, p.id), temporary));
  });

  it('when the temporary one itself was given with spaces around it', async () => {
    const t = await api.register();
    const p = await direct(t, `  ${temporary}  `);
    refused(await p.change(`  ${temporary}  `, temporary));
    expect((await p.change(`  ${temporary}  `, 'my-first-own-passphrase')).statusCode).toBe(204);
    refused(await p.change('my-first-own-passphrase', temporary));
  });

  it('for an account created before the hash was kept', async () => {
    const t = await api.register();
    const p = await direct(t);
    await sql('UPDATE app_user SET temporary_password_hash = NULL WHERE id = $1', [p.id]);
    refused(await p.change(temporary, ` ${temporary} `));
    expect((await p.change(temporary, 'my-first-own-passphrase')).statusCode).toBe(204);
    refused(await p.change('my-first-own-passphrase', temporary));
  });

  it('without refusing passwords that only resemble it, and is never stored as text', async () => {
    const t = await api.register();
    const p = await direct(t);
    const [row] = await sql<{ h: string }>(
      'SELECT temporary_password_hash AS h FROM app_user WHERE id = $1',
      [p.id],
    );
    expect(row?.h).toMatch(/^\$argon2id\$/);
    expect(row?.h).not.toContain(temporary);
    expect((await p.change(temporary, `${temporary}-mine`)).statusCode).toBe(204);
    // inner spaces and capital letters make a different password
    expect((await p.change(`${temporary}-mine`, 'Temporary phrase 2468')).statusCode).toBe(204);
  });

  it('but a person who never had one can return to an earlier password', async () => {
    const t = await api.register();
    const change = (currentPassword: string, newPassword: string) =>
      api.call('POST', '/auth/change-password', {
        token: t.owner.accessToken,
        body: { currentPassword, newPassword },
      });
    expect((await change(STRONG_PASSWORD, 'another-fine-passphrase')).statusCode).toBe(204);
    expect((await change('another-fine-passphrase', STRONG_PASSWORD)).statusCode).toBe(204);
  });
});
