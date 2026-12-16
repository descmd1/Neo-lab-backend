import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/bootstrap.js';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter.js';
import { createRootLogger } from '../../src/platform/logging/logger.js';
import { startApi, STRONG_PASSWORD, type Api } from '../support/api.js';
import { firstSignIn, provisionWebOperator } from '../support/operator-web.js';

/**
 * Prompt 9, Group 1: personal information and credentials must not reach the application logs.
 *
 * Every value below is a unique "canary". The flows push the canaries through registration,
 * sign-in (success and every kind of failure), invitations, staff changes, resets, suppliers, push
 * subscriptions, validation failures, conflicts, denials and a count return, with the logger
 * running at DEBUG (more verbose than staging and production allow). Then the whole captured log
 * is searched for each canary.
 *
 * A second test drives the "unhandled error" path (the one place that logs a whole error object)
 * with a real, unmapped PostgreSQL error raised by a parameterised query that carried a canary.
 */

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0),
  };
}

const tag = randomBytes(4).toString('hex');
const CANARY = {
  ownerEmail: `canary.owner.${tag}@pii-canary.test`,
  ownerName: `Canaryowner Surname${tag}`,
  business: `Canary Business ${tag}`,
  managerEmail: `canary.manager.${tag}@pii-canary.test`,
  attendantEmail: `canary.attendant.${tag}@pii-canary.test`,
  attendantPhone: '+2348031234567',
  renamed: `Canaryrenamed Person${tag}`,
  unknownEmail: `canary.stranger.${tag}@pii-canary.test`,
  supplierName: `Canary Supplier ${tag}`,
  supplierPhone: '+2348099887766',
  supplierNote: `canary supplier note ${tag}`,
  pushEndpoint: `https://push.pii-canary.test/endpoint-${tag}-${randomUUID()}`,
  pushKey: randomBytes(65).toString('base64url'),
  returnReason: `canary return reason ${tag}`,
  wrongPassword: `canary-wrong-password-${tag}`,
  newPassword: `canary-new-password-${tag}-xyz`,
  productName: `Canary Product ${tag}`,
};

let api: Api;
let sink: ReturnType<typeof capture>;
beforeAll(async () => {
  sink = capture();
  const logger = createRootLogger('debug', sink.stream);
  api = await startApi({
    build: (config, clock) => createApp(config, { clock, logger }),
  });
});
afterAll(async () => {
  await api.close();
});

describe('application logs during a realistic session', () => {
  it('never contain an email, phone, name, free text, push endpoint, password, token or reset code', async () => {
    const secrets: string[] = [];

    // registration (the operator issues the code outside the API)
    const t = await api.register({
      email: CANARY.ownerEmail,
      ownerName: CANARY.ownerName,
      businessName: CANARY.business,
    });
    secrets.push(t.owner.accessToken, t.owner.refreshToken);
    const owner = t.owner.accessToken;

    // sign-in: success, wrong password, unknown account, and a lockout
    const ok = await api.login(CANARY.ownerEmail);
    expect(ok.statusCode).toBe(200);
    secrets.push(ok.json<{ accessToken: string }>().accessToken);
    const refresh = ok.json<{ refreshToken: string }>().refreshToken;
    secrets.push(refresh);
    expect((await api.login(CANARY.ownerEmail, CANARY.wrongPassword, '10.9.9.9')).statusCode).toBe(
      401,
    );
    expect(
      (await api.login(CANARY.unknownEmail, CANARY.wrongPassword, '10.9.9.8')).statusCode,
    ).toBe(401);
    for (let i = 0; i < 7; i++)
      await api.login(CANARY.ownerEmail, `${CANARY.wrongPassword}-${i}`, '10.9.9.7');

    // refresh, reuse of the old token (theft path), logout
    const r1 = await api.call('POST', '/auth/refresh', { body: { refreshToken: refresh } });
    expect(r1.statusCode).toBe(200);
    secrets.push(r1.json<{ refreshToken: string }>().refreshToken);
    const reuse = await api.call('POST', '/auth/refresh', { body: { refreshToken: refresh } });
    expect([200, 401]).toContain(reuse.statusCode);

    // staff: a manager, an attendant with a phone, a rename, a reset code and its use
    const manager = await api.addStaff(owner, 'manager', { email: CANARY.managerEmail });
    const attendant = await api.addStaff(owner, 'attendant', {
      email: CANARY.attendantEmail,
      phone: CANARY.attendantPhone,
    });
    secrets.push(manager.accessToken, attendant.accessToken);
    const rename = await api.call('PATCH', `/staff/${attendant.user.id}`, {
      token: owner,
      body: { displayName: CANARY.renamed },
    });
    expect(rename.statusCode, rename.body).toBe(200);
    const reset = await api.call('POST', `/staff/${attendant.user.id}/reset-code`, {
      token: owner,
    });
    expect(reset.statusCode, reset.body).toBe(201);
    const resetCode = reset.json<{ code: string }>().code;
    secrets.push(resetCode);
    const used = await api.call('POST', '/auth/reset-password', {
      body: { code: resetCode, newPassword: CANARY.newPassword },
    });
    expect(used.statusCode, used.body).toBeLessThan(300);
    secrets.push(CANARY.newPassword);
    // the reset signed the attendant out everywhere: sign in again with the new password
    const again = await api.login(CANARY.attendantEmail, CANARY.newPassword);
    expect(again.statusCode, again.body).toBe(200);
    const attToken = again.json<{ accessToken: string }>().accessToken;
    secrets.push(attToken);

    // a conflict (an email already in use), a validation failure carrying canaries, a denial
    const invite = await api.call('POST', '/staff/invites', {
      token: owner,
      body: { role: 'attendant' },
    });
    const dup = await api.call('POST', '/auth/accept-invite', {
      body: {
        code: invite.json<{ code: string }>().code,
        displayName: CANARY.renamed,
        email: CANARY.ownerEmail,
        password: STRONG_PASSWORD,
      },
    });
    expect(dup.statusCode, dup.body).toBeGreaterThanOrEqual(400);
    const invalid = await api.call('POST', '/auth/register', {
      body: {
        businessName: CANARY.business,
        currency: 'XXX',
        timezone: 'Nowhere/Land',
        ownerName: CANARY.ownerName,
        email: CANARY.unknownEmail,
        password: 'short',
        registrationCode: 'not-a-code',
      },
    });
    expect(invalid.statusCode).toBe(400);
    const denied = await api.call('GET', '/reports/summary?from=2030-01-01&to=2030-01-02', {
      token: attToken,
    });
    expect(denied.statusCode).toBe(403);
    const badProduct = await api.call('POST', '/products', {
      token: owner,
      body: { id: 'not-a-uuid', name: CANARY.productName, units: 'x' },
    });
    expect(badProduct.statusCode).toBe(400);

    // supplier with a phone and a note, a push subscription, a count sent and returned
    const supplier = await api.app.inject({
      method: 'PUT',
      url: `/suppliers/${randomUUID()}`,
      remoteAddress: '10.0.0.1',
      headers: { authorization: `Bearer ${owner}` },
      payload: {
        name: CANARY.supplierName,
        phone: CANARY.supplierPhone,
        leadTimeDays: 3,
        note: CANARY.supplierNote,
      },
    });
    expect(supplier.statusCode, supplier.body).toBe(204);
    const sub = await api.call('POST', '/push/subscriptions', {
      token: attToken,
      body: {
        endpoint: CANARY.pushEndpoint,
        keys: { p256dh: CANARY.pushKey, auth: randomBytes(16).toString('base64url') },
      },
    });
    expect(sub.statusCode, sub.body).toBe(201);

    const productId = randomUUID();
    const unitId = randomUUID();
    expect(
      (
        await api.call('POST', '/products', {
          token: owner,
          body: {
            id: productId,
            name: CANARY.productName,
            category: '',
            reorderLevelBase: 0,
            isFavourite: false,
            units: [
              {
                id: unitId,
                name: 'kg',
                factor: 1,
                isBase: true,
                isDefaultSale: true,
                allowFraction: true,
              },
            ],
          },
        })
      ).statusCode,
    ).toBe(204);
    const minutesAgo = (m: number) =>
      new Date(api.clock.now().getTime() - m * 60_000).toISOString();
    const countId = randomUUID();
    const sent = await api.call('POST', '/stock/counts', {
      token: attToken,
      body: {
        id: countId,
        businessId: t.businessId,
        countedByUserId: attendant.user.id,
        deviceId: 'phone-1',
        scope: 'partial',
        startedAt: minutesAgo(40),
        submittedAt: minutesAgo(10),
        lines: [
          {
            productId,
            unitId,
            countedQty: '3',
            countedBase: '3',
            expectedBase: '0',
            countedAt: minutesAgo(30),
          },
        ],
      },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    const returned = await api.call('POST', `/stock/counts/${countId}/return`, {
      token: manager.accessToken,
      body: { reason: CANARY.returnReason },
    });
    expect(returned.statusCode, returned.body).toBe(200);

    // sign out
    await api.call('POST', '/auth/logout', {
      body: { refreshToken: r1.json<{ refreshToken: string }>().refreshToken },
    });

    // Platform Operator dashboard: password, authenticator secret, recovery codes, session token and
    // the one-time registration code must not reach the log either (D-071)
    const op = await firstSignIn(
      api,
      await provisionWebOperator(api, { email: `canary.operator.${tag}@pii-canary.test` }),
      `Canary-Operator-Password-${tag}`,
      '10.9.8.1',
    );
    const invitee = `canary.invitee.${tag}@pii-canary.test`;
    const issued = await api.call('POST', '/platform/operator/registration-invites', {
      headers: { authorization: `Bearer ${op.token}` },
      body: { email: invitee },
      ip: '10.9.8.2',
    });
    expect(issued.statusCode, issued.body).toBe(201);
    await api.call('POST', '/platform/operator/auth/login', {
      body: { email: op.email, password: `${CANARY.wrongPassword}-op` },
      ip: '10.9.8.3',
    });
    secrets.push(
      op.temporaryPassword,
      op.password,
      op.totpSecret,
      op.token,
      ...op.recoveryCodes,
      issued.json<{ code: string }>().code,
      op.email,
      invitee,
    );

    // the whole log, at debug level, must contain none of it
    const log = sink.text();
    expect(sink.lines().length).toBeGreaterThan(20); // the log really was captured
    const needles = [...Object.values(CANARY), STRONG_PASSWORD, ...secrets];
    const leaked = needles.filter((n) => n.length > 0 && log.includes(n));
    expect(leaked).toEqual([]);
    // nor a bearer header value in any form
    expect(log).not.toMatch(/bearer\s+ey/i);
    expect(log).not.toContain('Authorization');
  });

  it('writes request lines with the path only (no query string, no body)', () => {
    const requests = sink
      .lines()
      .map((l) => JSON.parse(l) as { msg?: string; path?: string })
      .filter((l) => l.msg === 'request completed');
    expect(requests.length).toBeGreaterThan(10);
    for (const r of requests) expect(r.path ?? '').not.toContain('?');
  });
});

// ----- the unhandled-error path -------------------------------------------------------------

describe('the unhandled-error log path (a real unmapped PostgreSQL error)', () => {
  const probe = capture();
  let app: NestFastifyApplication;
  let client: pg.Client;
  const canaryParam = `canary-param-${tag}@pii-canary.test`;

  @Controller('probe')
  class ProbeController {
    @Get('db-error')
    async dbError(): Promise<never> {
      // the application role has no privilege on operator tables: SQLSTATE 42501, which the API
      // does not map to a client error, so the filter logs the whole error object.
      await client.query('SELECT 1 FROM operator_account WHERE handle = $1', [canaryParam]);
      throw new Error('unreachable');
    }
  }
  @Module({ controllers: [ProbeController] })
  class ProbeModule {}

  beforeAll(async () => {
    client = new pg.Client({ connectionString: api.db.appUrl });
    await client.connect();
    const logger = createRootLogger('debug', probe.stream);
    app = await NestFactory.create<NestFastifyApplication>(
      ProbeModule,
      new FastifyAdapter({ loggerInstance: logger }),
      { logger: false },
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await app.close();
    await client.end();
  });

  it('logs the error for operators but keeps the query parameter, and sends the client nothing specific', async () => {
    const res = await app.inject({ method: 'GET', url: '/probe/db-error' });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain(canaryParam);
    expect(res.body).not.toMatch(/operator_account|permission denied/i);
    const text = probe.text();
    expect(text).toContain('unhandled error'); // the path really ran
    expect(text).not.toContain(canaryParam);
  });
});
