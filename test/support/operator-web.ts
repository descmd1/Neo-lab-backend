import { randomBytes } from 'node:crypto';
import { setOperatorCredentials } from '../../src/operator/commands.js';
import { PasswordService } from '../../src/modules/auth/password.service.js';
import { decryptSecret, totpNow } from '../../src/modules/auth/operator-mfa.js';
import { STRONG_PASSWORD, type Api } from './api.js';
import { insertOperator, newOperator, type TestOperator } from './operators.js';

/** A base64 32-byte key for OPERATOR_MFA_KEY in tests. */
export const testMfaKey = (): string => randomBytes(32).toString('base64');

export interface WebOperator {
  handle: string;
  email: string;
  operatorId: string;
  key: TestOperator;
  temporaryPassword: string;
}

let n = 0;

/** Registers an operator and gives them dashboard credentials the way the command line does. */
export async function provisionWebOperator(
  api: Api,
  options: { handle?: string; email?: string } = {},
): Promise<WebOperator> {
  const handle = options.handle ?? `web.op${(n++).toString(36)}${randomBytes(2).toString('hex')}`;
  const email = options.email ?? `${handle}@ops.example.test`;
  const key = newOperator(handle);
  const c = await api.db.ownerClient();
  try {
    const operatorId = await insertOperator(c, key, api.clock.now());
    const passwords = new PasswordService(api.config);
    const made = await setOperatorCredentials(
      {
        client: c,
        origin: 'test-host',
        now: () => api.clock.now(),
        key: key.key,
        hashPassword: (p) => passwords.hash(p),
      },
      { handle, email, reason: 'test fixture' },
    );
    return { handle, email, operatorId, key, temporaryPassword: made.temporaryPassword };
  } finally {
    await c.end();
  }
}

export interface ActiveOperator extends WebOperator {
  token: string;
  password: string;
  totpSecret: string;
  recoveryCodes: string[];
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
export const opHeaders = bearer;

export const BASE = '/platform/operator';

/** The full first sign-in: temporary password -> new password -> sign in -> enrol authenticator -> active. */
export async function firstSignIn(
  api: Api,
  op: WebOperator,
  password = `${STRONG_PASSWORD}-operator`,
  ip = '10.20.0.1',
): Promise<ActiveOperator> {
  const login = await api.call('POST', `${BASE}/auth/login`, {
    body: { email: op.email, password: op.temporaryPassword },
    ip,
  });
  if (login.statusCode !== 200) throw new Error(`login failed: ${login.statusCode} ${login.body}`);
  const pending = login.json<{ status: string; sessionToken: string }>();
  if (pending.status !== 'password_change_required')
    throw new Error(`unexpected ${pending.status}`);
  const changed = await api.call('POST', `${BASE}/auth/password/change`, {
    headers: bearer(pending.sessionToken),
    body: { currentPassword: op.temporaryPassword, newPassword: password },
    ip,
  });
  if (changed.statusCode !== 204)
    throw new Error(`password change failed: ${changed.statusCode} ${changed.body}`);
  const again = await api.call('POST', `${BASE}/auth/login`, {
    body: { email: op.email, password },
    ip,
  });
  const enrolToken = again.json<{ status: string; sessionToken: string }>();
  if (enrolToken.status !== 'mfa_enrolment_required')
    throw new Error(`unexpected ${enrolToken.status}`);
  const start = await api.call('POST', `${BASE}/auth/mfa/enrol`, {
    headers: bearer(enrolToken.sessionToken),
    ip,
  });
  const { secret } = start.json<{ secret: string }>();
  const done = await api.call('POST', `${BASE}/auth/mfa/enrol/confirm`, {
    headers: bearer(enrolToken.sessionToken),
    body: { code: totpNow(secret, api.clock.now()) },
    ip,
  });
  if (done.statusCode !== 200) throw new Error(`enrol failed: ${done.statusCode} ${done.body}`);
  const active = done.json<{ sessionToken: string; recoveryCodes: string[] }>();
  return {
    ...op,
    token: active.sessionToken,
    password,
    totpSecret: secret,
    recoveryCodes: active.recoveryCodes,
  };
}

/** A later sign-in for an enrolled operator: password then a code from their authenticator. */
export async function signIn(api: Api, op: ActiveOperator, ip = '10.20.0.2'): Promise<string> {
  const login = await api.call('POST', `${BASE}/auth/login`, {
    body: { email: op.email, password: op.password },
    ip,
  });
  if (login.statusCode !== 200) throw new Error(`login failed: ${login.statusCode} ${login.body}`);
  const pending = login.json<{ status: string; sessionToken: string }>();
  // each 30-second step works once: move the fake clock on to a fresh step
  api.clock.advanceSeconds(31);
  const res = await api.call('POST', `${BASE}/auth/mfa/verify`, {
    headers: bearer(pending.sessionToken),
    body: { code: totpNow(op.totpSecret, api.clock.now()) },
    ip,
  });
  if (res.statusCode !== 200) throw new Error(`mfa failed: ${res.statusCode} ${res.body}`);
  return res.json<{ sessionToken: string }>().sessionToken;
}

export { decryptSecret, totpNow };
