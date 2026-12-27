import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OperatorSessionService } from '../../src/modules/auth/operator-session.service.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import {
  approveCredentialReset,
  claimCredentialReset,
  disableOperator,
  requestCredentialReset,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { startApi, type Api } from '../support/api.js';
import {
  BASE,
  firstSignIn,
  opHeaders,
  provisionWebOperator,
  testMfaKey,
  totpNow,
  type ActiveOperator,
} from '../support/operator-web.js';
import { insertOperator, newOperator, type TestOperator } from '../support/operators.js';

/**
 * D-088: nothing checked against an operator's old sign-in completes once the account has been
 * reset, disabled or signed out everywhere. The reset and disable are the real commands.
 */
let api: Api;
let admin: TestOperator;
let second: TestOperator;
beforeAll(async () => {
  api = await startApi({ env: { OPERATOR_MFA_KEY: testMfaKey() } });
  admin = newOperator('race.admin');
  second = newOperator('race.second');
  await withDb(async (ctx) => {
    await insertOperator(ctx(admin).client, admin, api.clock.now());
    await insertOperator(ctx(second).client, second, api.clock.now());
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await api.close();
});

async function withDb<T>(
  work: (ctx: (by: TestOperator) => OperatorContext) => Promise<T>,
): Promise<T> {
  const client = await api.db.ownerClient();
  const passwords = new PasswordService(api.config);
  try {
    return await work((by) => ({
      client,
      origin: 'test-host',
      now: () => api.clock.now(),
      key: by.key,
      hashPassword: (p) => passwords.hash(p),
    }));
  } finally {
    await client.end();
  }
}

const disable = (op: ActiveOperator) =>
  withDb((ctx) => disableOperator(ctx(admin), { handle: op.handle, reason: 'test' }));

/** request, approve (another operator), claim (the target): the only way to reset a sign-in. */
const reset = (op: ActiveOperator) =>
  withDb(async (ctx) => {
    const { requestId } = await requestCredentialReset(ctx(admin), {
      handle: op.handle,
      channel: 'in person',
      reason: 'test',
    });
    await approveCredentialReset(ctx(second), { requestId, note: 'ok' });
    return (await claimCredentialReset(ctx(op.key), { requestId })).temporaryPassword;
  });

let ips = 0;
const nextIp = () => `10.40.${Math.floor(++ips / 200)}.${ips % 200}`;
const enrolled = async () => firstSignIn(api, await provisionWebOperator(api), undefined, nextIp());

const login = (op: { email: string }, password: string) =>
  api.call('POST', `${BASE}/auth/login`, { body: { email: op.email, password }, ip: nextIp() });
const step = (path: string, token: string, body?: object) =>
  api.call('POST', `${BASE}/auth/${path}`, { headers: opHeaders(token), body, ip: nextIp() });

const sql = async <R extends object>(text: string, values: unknown[]): Promise<R[]> =>
  withDb(async (ctx) => (await ctx(admin).client.query<R>(text, values)).rows);
const liveSessions = async (op: ActiveOperator): Promise<number> =>
  (
    await sql<{ n: number }>(
      'SELECT count(*)::int AS n FROM operator_session WHERE operator_id = $1 AND revoked_at IS NULL',
      [op.operatorId],
    )
  )[0]?.n ?? -1;

function gate() {
  let reached!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  const opened = new Promise<void>((r) => (release = r));
  return {
    arrived,
    release,
    pause: async () => {
      reached();
      await opened;
    },
  };
}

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

/** Stops the next request after the guard has accepted its session. */
function pauseAfterTheGuard() {
  const g = gate();
  const sessions = api.app.get(OperatorSessionService);
  const authenticate = sessions.authenticate.bind(sessions);
  vi.spyOn(sessions, 'authenticate').mockImplementationOnce(async (token, stages) => {
    const found = await authenticate(token, stages);
    await g.pause();
    return found;
  });
  return g;
}

const someoneIsBlocked = () =>
  vi.waitFor(async () => {
    const [row] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      [],
    );
    expect(row?.n).toBeGreaterThan(0);
  });

describe('an operator sign-in that is overtaken', () => {
  it('by a credential reset gets no session', async () => {
    const op = await enrolled();
    const paused = pauseAfterVerifying(op.password);
    const signingIn = login(op, op.password).then((r) => r);
    await paused.arrived;
    await reset(op);
    paused.release();
    expect((await signingIn).statusCode).toBe(401);
    expect(await liveSessions(op)).toBe(0);
  });

  it('by a password change gets no session', async () => {
    const op = await enrolled();
    const paused = pauseAfterVerifying(op.password);
    const signingIn = login(op, op.password).then((r) => r);
    await paused.arrived;
    api.clock.advanceSeconds(31);
    const changed = await step('password/change', op.token, {
      currentPassword: op.password,
      newPassword: 'another-operator-passphrase',
      code: totpNow(op.totpSecret, api.clock.now()),
    });
    expect(changed.statusCode, changed.body).toBe(204);
    paused.release();
    expect((await signingIn).statusCode).toBe(401);
    expect(await liveSessions(op)).toBe(0);
  });

  it('by a disable gets no session', async () => {
    const op = await enrolled();
    const paused = pauseAfterVerifying(op.password);
    const signingIn = login(op, op.password).then((r) => r);
    await paused.arrived;
    await disable(op);
    paused.release();
    expect((await signingIn).statusCode).toBe(403);
    expect(await liveSessions(op)).toBe(0);
  });

  it.each(['reset', 'disable', 'sign-out everywhere'] as const)(
    'that holds the lock first makes the %s wait, and its session is then ended',
    async (what) => {
      const op = await enrolled();
      const g = gate();
      const sessions = api.app.get(OperatorSessionService);
      const create = sessions.create.bind(sessions);
      vi.spyOn(sessions, 'create').mockImplementationOnce(async (trx, id, stage) => {
        await g.pause();
        return create(trx, id, stage);
      });
      const signingIn = login(op, op.password).then((r) => r);
      await g.arrived;
      const other: Promise<unknown> =
        what === 'reset'
          ? reset(op)
          : what === 'disable'
            ? disable(op)
            : step('sessions/revoke-all', op.token).then((r) => {
                expect(r.statusCode).toBeLessThan(300);
              });
      await someoneIsBlocked();
      g.release();
      expect((await signingIn).statusCode).toBe(200);
      await other;
      expect(await liveSessions(op)).toBe(0);
    },
  );
});

describe('a step overtaken after the session was accepted', () => {
  it('a password change does not overwrite a credential reset', async () => {
    const op = await enrolled();
    const paused = pauseAfterVerifying(op.password);
    api.clock.advanceSeconds(31);
    const changing = step('password/change', op.token, {
      currentPassword: op.password,
      newPassword: 'chosen-with-the-old-password',
      code: totpNow(op.totpSecret, api.clock.now()),
    }).then((r) => r);
    await paused.arrived;
    const temporary = await reset(op);
    paused.release();
    expect((await changing).statusCode).toBe(401);
    expect((await login(op, temporary)).statusCode).toBe(200);
    expect((await login(op, 'chosen-with-the-old-password')).statusCode).toBe(401);
  });

  it('a code does not complete a sign-in ended by a disable', async () => {
    const op = await enrolled();
    const pending = (await login(op, op.password)).json<{ sessionToken: string }>().sessionToken;
    api.clock.advanceSeconds(31);
    const code = totpNow(op.totpSecret, api.clock.now());
    const paused = pauseAfterTheGuard();
    const verifying = step('mfa/verify', pending, { code }).then((r) => r);
    await paused.arrived;
    await disable(op);
    paused.release();
    expect((await verifying).statusCode).toBe(401);
    expect(await liveSessions(op)).toBe(0);
  });

  it('an ended session cannot start enrolling an authenticator', async () => {
    const op = await enrolled();
    const temporary = await reset(op);
    const changeToken = (await login(op, temporary)).json<{ sessionToken: string }>().sessionToken;
    expect(
      (
        await step('password/change', changeToken, {
          currentPassword: temporary,
          newPassword: 'a-new-operator-passphrase',
        })
      ).statusCode,
    ).toBe(204);
    const enrolToken = (await login(op, 'a-new-operator-passphrase')).json<{
      sessionToken: string;
    }>().sessionToken;
    const paused = pauseAfterTheGuard();
    const enrolling = step('mfa/enrol', enrolToken).then((r) => r);
    await paused.arrived;
    await reset(op);
    paused.release();
    expect((await enrolling).statusCode).toBe(401);
    const [row] = await sql<{ s: string | null }>(
      'SELECT totp_secret_enc AS s FROM operator_credential WHERE operator_id = $1',
      [op.operatorId],
    );
    expect(row?.s).toBeNull();
  });
});
