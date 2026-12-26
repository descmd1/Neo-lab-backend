import { randomBytes } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { LightMyRequestResponse } from 'fastify';
import { createApp } from '../../src/bootstrap.js';
import { createRegistrationInvite } from '../../src/operator/commands.js';
import { insertOperator, newOperator } from './operators.js';
import type { Clock } from '../../src/platform/clock.js';
import { parseConfig, type AppConfig } from '../../src/platform/config/env.schema.js';
import { createTestDatabase, type TestDatabase } from './test-db.js';

/** The operator the harness issues registration codes as (a separate key per test process). */
export const harnessOperator = newOperator('harness');

/** A clock tests can move, to exercise expiry without waiting. */
export class FakeClock implements Clock {
  private current: number;
  constructor(start: Date = new Date()) {
    this.current = start.getTime();
  }
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current += ms;
  }
  advanceSeconds(s: number): void {
    this.advance(s * 1000);
  }
  advanceHours(h: number): void {
    this.advance(h * 3_600_000);
  }
  advanceDays(d: number): void {
    this.advance(d * 86_400_000);
  }
}

export const STRONG_PASSWORD = 'correct-horse-battery-staple';

export interface Session {
  accessToken: string;
  refreshToken: string;
  deviceId: string;
  user: { id: string; displayName: string; role: 'owner' | 'manager' | 'attendant' };
}

export interface Tenant {
  businessId: string;
  email: string;
  owner: Session;
}

export interface Api {
  app: NestFastifyApplication;
  db: TestDatabase;
  clock: FakeClock;
  config: AppConfig;
  call(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    options?: { body?: unknown; token?: string; ip?: string; headers?: Record<string, string> },
  ): Promise<LightMyRequestResponse>;
  /** Issues a registration code the way an operator does (through the audited command). */
  registrationCode(options: { email: string; days?: number }): Promise<string>;
  /** Registers a business; issues a registration code first unless `registrationCode` is given. */
  register(overrides?: Record<string, unknown>): Promise<Tenant>;
  /** Owner (or manager) creates an invite and the invitee accepts it; returns the new session. */
  addStaff(
    inviterToken: string,
    role: 'manager' | 'attendant',
    overrides?: Record<string, unknown>,
  ): Promise<Session & { email: string }>;
  login(identifier: string, password?: string, ip?: string): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

let counter = 0;
export const uniqueEmail = (label = 'user'): string =>
  `${label}-${Date.now().toString(36)}-${(counter++).toString(36)}-${randomBytes(3).toString('hex')}@example.test`;

export interface StartOptions {
  env?: Record<string, string>;
  clock?: FakeClock;
  db?: TestDatabase;
  /** migrate as a schema owner that is neither superuser nor BYPASSRLS, like a managed database */
  ordinaryOwner?: boolean;
  /** build the application yourself (e.g. add probe controllers); defaults to createApp */
  build?: (config: AppConfig, clock: FakeClock) => Promise<NestFastifyApplication>;
}

/** Boots the whole application against a throw-away real PostgreSQL database. */
export async function startApi(options: StartOptions = {}): Promise<Api> {
  const db =
    options.db ??
    (await createTestDatabase({ migrate: true, ordinaryOwner: options.ordinaryOwner === true }));
  const clock = options.clock ?? new FakeClock();
  const config = parseConfig({
    APP_ENV: 'test',
    DATABASE_URL: db.appUrl,
    // cheap hashing keeps the suite fast; production-like environments refuse weak settings
    AUTH_ARGON2_MEMORY_KIB: '1024',
    AUTH_ARGON2_PASSES: '1',
    AUTH_MAX_ATTEMPTS_PER_IP: '10000',
    OPERATOR_MFA_KEY: randomBytes(32).toString('base64'),
    ...options.env,
  });
  const app = options.build
    ? await options.build(config, clock)
    : await createApp(config, { clock });

  const call: Api['call'] = (method, url, opts = {}) =>
    app.inject({
      method,
      url,
      ...(opts.body === undefined ? {} : { payload: opts.body as Record<string, unknown> }),
      remoteAddress: opts.ip ?? '10.0.0.1',
      headers: {
        ...(opts.token === undefined ? {} : { authorization: `Bearer ${opts.token}` }),
        ...opts.headers,
      },
    });

  const toSession = (body: Record<string, unknown>): Session => ({
    accessToken: body.accessToken as string,
    refreshToken: body.refreshToken as string,
    deviceId: body.deviceId as string,
    user: body.user as Session['user'],
  });

  const api: Api = {
    app,
    db,
    clock,
    config,
    call,
    async registrationCode(options) {
      const client = await db.ownerClient();
      try {
        await insertOperator(client, harnessOperator, clock.now());
        const created = await createRegistrationInvite(
          { client, origin: 'test-host', now: () => clock.now(), key: harnessOperator.key },
          {
            note: 'integration test',
            reason: 'test fixture',
            days: options.days ?? 14,
            email: options.email,
          },
        );
        return created.code;
      } finally {
        await client.end();
      }
    },
    async register(overrides = {}) {
      const email = (overrides.email as string | undefined) ?? uniqueEmail('owner');
      const registrationCode =
        'registrationCode' in overrides
          ? overrides.registrationCode
          : await api.registrationCode({ email });
      const res = await call('POST', '/auth/register', {
        body: {
          businessName: 'Mama Put Foods',
          currency: 'NGN',
          timezone: 'Africa/Lagos',
          ownerName: 'Ada Okafor',
          email,
          password: STRONG_PASSWORD,
          registrationCode,
          ...overrides,
        },
      });
      if (res.statusCode !== 201) {
        throw new Error(`register failed: ${res.statusCode} ${res.body}`);
      }
      const body = res.json<Record<string, unknown>>();
      return {
        businessId: (body.business as { id: string }).id,
        email,
        owner: toSession(body),
      };
    },
    async addStaff(inviterToken, role, overrides = {}) {
      const invite = await call('POST', '/staff/invites', { token: inviterToken, body: { role } });
      if (invite.statusCode !== 201)
        throw new Error(`invite failed: ${invite.statusCode} ${invite.body}`);
      const email = (overrides.email as string | undefined) ?? uniqueEmail(role);
      const res = await call('POST', '/auth/accept-invite', {
        body: {
          code: invite.json<{ code: string }>().code,
          displayName: role === 'manager' ? 'Mike Manager' : 'Tola Attendant',
          email,
          password: STRONG_PASSWORD,
          ...overrides,
        },
      });
      if (res.statusCode !== 201) throw new Error(`accept failed: ${res.statusCode} ${res.body}`);
      return { ...toSession(res.json<Record<string, unknown>>()), email };
    },
    login(identifier, password = STRONG_PASSWORD, ip) {
      return call('POST', '/auth/login', {
        body: { identifier, password },
        ...(ip === undefined ? {} : { ip }),
      });
    },
    async close() {
      await app.close();
      if (options.db === undefined) await db.drop();
    },
  };
  return api;
}
