import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createApiClient } from '../../clients/typescript/index.js';
import { createApp } from '../../src/bootstrap.js';
import { parseConfig } from '../../src/platform/config/env.schema.js';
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

  it('documents health, readiness and the shared error schema', () => {
    const doc = buildOpenApiDocument(app);
    expect(Object.keys(doc.paths).sort()).toEqual(['/health', '/ready']);
    const schemas = doc.components?.schemas ?? {};
    expect(Object.keys(schemas)).toEqual(
      expect.arrayContaining(['ErrorResponseDto', 'ErrorDetailDto']),
    );
    const ready = doc.paths['/ready']?.get;
    expect(Object.keys(ready?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '500', '503']),
    );
  });

  it('keeps clients/typescript/schema.d.ts in sync with the spec', () => {
    const result = spawnSync(process.execPath, ['scripts/generate-client.mjs', '--check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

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
