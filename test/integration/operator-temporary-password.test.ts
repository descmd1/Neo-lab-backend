import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveCredentialReset,
  claimCredentialReset,
  requestCredentialReset,
  type OperatorContext,
} from '../../src/operator/commands.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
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

/** D-089: an operator can never make a temporary password their own, however it is spelled. */
let api: Api;
let admin: TestOperator;
let second: TestOperator;
beforeAll(async () => {
  api = await startApi({ env: { OPERATOR_MFA_KEY: testMfaKey() } });
  admin = newOperator('temp.admin');
  second = newOperator('temp.second');
  await withDb(async (ctx) => {
    await insertOperator(ctx(admin).client, admin, api.clock.now());
    await insertOperator(ctx(second).client, second, api.clock.now());
  });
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
const nextIp = () => `10.50.0.${++ips}`;
const login = (email: string, password: string) =>
  api.call('POST', `${BASE}/auth/login`, { body: { email, password }, ip: nextIp() });
const change = (token: string, body: object) =>
  api.call('POST', `${BASE}/auth/password/change`, {
    headers: opHeaders(token),
    body,
    ip: nextIp(),
  });

const spellings = (temporary: string): [string, string][] => [
  ['as issued', temporary],
  ['a leading space', ` ${temporary}`],
  ['a trailing space', `${temporary} `],
  ['spaces and tabs around it', `  \t${temporary}\t  `],
  ['a next-line character', `${temporary}\u0085`],
  ['a control character', `${temporary}\u0001`],
  ['a braille blank', `${temporary}\u2800`],
  ['a non-breaking space', `${temporary}\u00a0`],
  ['a zero-width space', `${temporary.slice(0, 6)}\u200b${temporary.slice(6)}`],
  ['a Cyrillic letter', temporary.replace('p', '\u0440')],
  ['a non-breaking hyphen', temporary.replace('-', '\u2011')],
];

const expectRefused = async (token: string, body: object, name: string) => {
  const res = await change(token, body);
  expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
  expect(res.json<{ details?: { field: string; rule: string }[] }>().details?.[0]?.field).toBe(
    'newPassword',
  );
};

describe('an operator temporary password', () => {
  it('is refused at the forced change, then and for good', async () => {
    const provisioned = await provisionWebOperator(api);
    const temporary = provisioned.temporaryPassword;
    const pending = (await login(provisioned.email, temporary)).json<{ sessionToken: string }>();

    for (const [name, spelling] of spellings(temporary)) {
      await expectRefused(
        pending.sessionToken,
        { currentPassword: temporary, newPassword: spelling },
        name,
      );
    }
    // nothing changed: the temporary password still leads to the forced change
    expect((await login(provisioned.email, temporary)).json<{ status: string }>().status).toBe(
      'password_change_required',
    );

    const op = await firstSignIn(api, provisioned, undefined, nextIp());
    api.clock.advanceSeconds(31);
    for (const [name, spelling] of spellings(temporary)) {
      await expectRefused(
        op.token,
        {
          currentPassword: op.password,
          newPassword: spelling,
          code: totpNow(op.totpSecret, api.clock.now()),
        },
        name,
      );
    }
    expect((await login(op.email, op.password)).statusCode).toBe(200);
  });

  it('is refused after a reset, as are the ones issued before it', async () => {
    const op = await firstSignIn(api, await provisionWebOperator(api), undefined, nextIp());
    const temporary = await reset(op);
    const pending = (await login(op.email, temporary)).json<{ sessionToken: string }>();
    const body = (newPassword: string) => ({ currentPassword: temporary, newPassword });

    for (const [name, spelling] of spellings(temporary)) {
      await expectRefused(pending.sessionToken, body(spelling), name);
    }
    await expectRefused(pending.sessionToken, body(`${op.temporaryPassword} `), 'the first one');

    const chosen = await change(pending.sessionToken, body('  a chosen passphrase, spaced  '));
    expect(chosen.statusCode, chosen.body).toBe(204);
    // what they chose is hashed as typed: the spaces are part of it
    expect((await login(op.email, '  a chosen passphrase, spaced  ')).statusCode).toBe(200);
    expect((await login(op.email, 'a chosen passphrase, spaced')).statusCode).toBe(401);
  });
});
