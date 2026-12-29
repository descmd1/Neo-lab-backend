import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApiClient } from '../../clients/typescript/index.js';
import { createApp } from '../../src/bootstrap.js';
import { parseConfig } from '../../src/platform/config/env.schema.js';
import { ERROR_CODES } from '../../src/platform/http/errors.js';
import { buildOpenApiDocument, serializeOpenApi } from '../../src/platform/http/openapi.js';

const root = path.resolve(import.meta.dirname, '../..');

describe('OpenAPI document and generated client', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    app = await createApp(
      parseConfig({
        APP_ENV: 'development',
        DATABASE_URL: 'postgres://placeholder:placeholder@localhost:5432/openapi_generation',
        LOG_LEVEL: 'silent',
        ENABLE_API_DOCS: 'false',
      }),
    );
  });
  afterAll(async () => {
    await app.close();
  });

  it('generates a deterministic document', () => {
    const a = serializeOpenApi(buildOpenApiDocument(app));
    const b = serializeOpenApi(buildOpenApiDocument(app));
    expect(a).toBe(b);
    expect(a.endsWith('\n')).toBe(true);
    expect(a).not.toContain('\r');
  });

  it('matches the committed openapi/openapi.json', async () => {
    const committed = await readFile(path.join(root, 'openapi', 'openapi.json'), 'utf8');
    expect(serializeOpenApi(buildOpenApiDocument(app))).toBe(committed);
  });

  it('documents every public route and the shared error schema', () => {
    const doc = buildOpenApiDocument(app);
    expect(Object.keys(doc.paths).sort()).toEqual([
      '/alerts',
      '/alerts/{id}',
      '/audit',
      '/audit/device-records',
      '/audit/device-records/{recordId}',
      '/auth/accept-invite',
      '/auth/change-password',
      '/auth/google',
      '/auth/google/register',
      '/auth/login',
      '/auth/logout',
      '/auth/refresh',
      '/auth/register',
      '/auth/reset-password',
      '/catalogue',
      '/catalogue/templates',
      '/categories',
      '/categories/{id}',
      '/health',
      '/me',
      '/platform/operator/auth/login',
      '/platform/operator/auth/logout',
      '/platform/operator/auth/mfa/enrol',
      '/platform/operator/auth/mfa/enrol/confirm',
      '/platform/operator/auth/mfa/verify',
      '/platform/operator/auth/password/change',
      '/platform/operator/auth/sessions/revoke-all',
      '/platform/operator/me',
      '/platform/operator/registration-invites',
      '/platform/operator/registration-invites/{id}',
      '/platform/operator/registration-invites/{id}/revoke',
      '/products',
      '/products/bulk',
      '/products/from-catalogue',
      '/products/{id}',
      '/products/{id}/convert',
      '/products/{id}/photo',
      '/products/{id}/restore',
      '/products/{id}/units',
      '/purchase-orders/{id}',
      '/push/subscriptions',
      '/push/subscriptions/{id}',
      '/ready',
      '/reports/export.csv',
      '/reports/margin',
      '/reports/movers',
      '/reports/sales',
      '/reports/stock-value',
      '/reports/summary',
      '/reports/waste',
      '/reports/weekly',
      '/staff',
      '/staff/invites',
      '/staff/invites/{id}',
      '/staff/{id}',
      '/staff/{id}/reset-code',
      '/stock',
      '/stock/counts',
      '/stock/counts/{id}',
      '/stock/counts/{id}/confirm',
      '/stock/counts/{id}/return',
      '/stock/counts/{sessionId}/variance',
      '/stock/{productId}/batches',
      '/stock/{productId}/batches/{batchId}/approve-expired',
      '/stock/{productId}/movements',
      '/suppliers/cost-history',
      '/suppliers/{id}',
      '/sync/conflicts',
      '/sync/conflicts/{id}/resolve',
      '/sync/events',
      '/sync/pull',
    ]);
    const schemas = doc.components?.schemas ?? {};
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining(['ErrorResponseDto', 'ErrorDetailDto']),
    );
    const ready = doc.paths['/ready']?.get;
    expect(Object.keys(ready?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '500', '503']),
    );
  });

  it('documents the bearer scheme and marks exactly the authenticated operations with it', () => {
    const doc = buildOpenApiDocument(app);
    expect(doc.components?.securitySchemes).toEqual({
      bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    });
    const secured: string[] = [];
    for (const [route, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (typeof op !== 'object' || op === null || !('responses' in op)) continue;
        const security = (op as { security?: unknown[] }).security;
        if (security !== undefined) {
          expect(security).toEqual([{ bearer: [] }]);
          secured.push(`${method.toUpperCase()} ${route}`);
        }
      }
    }
    expect(secured.sort()).toEqual([
      'DELETE /categories/{id}',
      'DELETE /products/{id}',
      'DELETE /products/{id}/photo',
      'DELETE /push/subscriptions/{id}',
      'DELETE /staff/invites/{id}',
      'GET /alerts',
      'GET /audit',
      'GET /audit/device-records/{recordId}',
      'GET /catalogue',
      'GET /catalogue/templates',
      'GET /categories',
      'GET /me',
      'GET /products',
      'GET /products/{id}',
      'GET /products/{id}/convert',
      'GET /products/{id}/photo',
      'GET /products/{id}/units',
      'GET /reports/export.csv',
      'GET /reports/margin',
      'GET /reports/movers',
      'GET /reports/sales',
      'GET /reports/stock-value',
      'GET /reports/summary',
      'GET /reports/waste',
      'GET /reports/weekly',
      'GET /staff',
      'GET /staff/invites',
      'GET /stock',
      'GET /stock/counts',
      'GET /stock/counts/{id}',
      'GET /stock/counts/{sessionId}/variance',
      'GET /stock/{productId}/batches',
      'GET /stock/{productId}/movements',
      'GET /suppliers/cost-history',
      'GET /sync/conflicts',
      'GET /sync/pull',
      'PATCH /alerts/{id}',
      'PATCH /categories/{id}',
      'PATCH /products/{id}',
      'PATCH /staff/{id}',
      'POST /audit/device-records',
      'POST /auth/change-password',
      'POST /categories',
      'POST /products',
      'POST /products/bulk',
      'POST /products/from-catalogue',
      'POST /products/{id}/restore',
      'POST /push/subscriptions',
      'POST /staff',
      'POST /staff/invites',
      'POST /staff/{id}/reset-code',
      'POST /stock/counts',
      'POST /stock/counts/{id}/confirm',
      'POST /stock/counts/{id}/return',
      'POST /stock/{productId}/batches/{batchId}/approve-expired',
      'POST /sync/conflicts/{id}/resolve',
      'POST /sync/events',
      'PUT /products/{id}/photo',
      'PUT /products/{id}/units',
      'PUT /purchase-orders/{id}',
      'PUT /suppliers/{id}',
    ]);
  });

  it('documents 401 on every authenticated operation and 403 where a permission is required', () => {
    const doc = buildOpenApiDocument(app);
    for (const [route, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (typeof op !== 'object' || op === null || !('responses' in op)) continue;
        const o = op as { security?: unknown[]; responses: Record<string, unknown> };
        const label = `${method.toUpperCase()} ${route}`;
        if (o.security !== undefined) expect(o.responses, label).toHaveProperty('401');
        if (route.startsWith('/staff')) expect(o.responses, label).toHaveProperty('403');
      }
    }
  });

  it('every error response uses the shared error schema', () => {
    const doc = buildOpenApiDocument(app);
    for (const [route, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (typeof op !== 'object' || op === null || !('responses' in op)) continue;
        const responses = (op as { responses: Record<string, unknown> }).responses;
        for (const [status, response] of Object.entries(responses)) {
          if (Number(status) < 400) continue;
          if (route === '/ready' && status === '503') continue; // documented as the readiness report
          expect(JSON.stringify(response), `${method} ${route} ${status}`).toContain(
            '#/components/schemas/ErrorResponseDto',
          );
        }
      }
    }
  });

  it('the documented error codes are exactly the ERROR_CODES catalogue', () => {
    const doc = buildOpenApiDocument(app);
    const schema = doc.components?.schemas?.ErrorResponseDto as {
      properties: { code: { enum: string[] } };
    };
    expect([...schema.properties.code.enum].sort()).toEqual(Object.keys(ERROR_CODES).sort());
  });

  it('never exposes password hashes, token hashes or secrets in any response schema', () => {
    const doc = buildOpenApiDocument(app);
    const forbidden = /passwordHash|password_hash|tokenHash|token_hash|codeHash|jwtSecret|secret/i;
    const schemas = doc.components?.schemas ?? {};
    for (const [name, schema] of Object.entries(schemas)) {
      if (/^(Login|Register|ChangePassword|ResetPassword|AcceptInvite|Refresh)Dto$/.test(name))
        continue; // request bodies legitimately carry passwords
      // the one-time TOTP secret returned to the authenticated operator during enrolment (shown once)
      if (name === 'OperatorMfaEnrolmentDto') continue;
      expect(
        Object.keys((schema as { properties?: object }).properties ?? {}).filter((k) =>
          forbidden.test(k),
        ),
        name,
      ).toEqual([]);
    }
  });

  // starts a second Node process: more than the 5 s default when the machine is busy
  it('keeps clients/typescript/schema.d.ts in sync with the spec', () => {
    const result = spawnSync(process.execPath, ['scripts/generate-client.mjs', '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  }, 30_000);

  it('the generated client calls the documented path and parses the typed response', async () => {
    const calls: string[] = [];
    const client = createApiClient({
      baseUrl: 'http://api.test',
      fetch: (req: Request) => {
        calls.push(`${req.method} ${new URL(req.url).pathname}`);
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'ok' }), {
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    const { data } = await client.GET('/health');
    expect(calls).toEqual(['GET /health']);
    expect(data?.status).toBe('ok');
  });
});
