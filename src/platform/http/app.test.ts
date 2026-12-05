import { Body, Controller, Get, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../bootstrap.js';
import { parseConfig } from '../config/env.schema.js';
import { AllExceptionsFilter } from './all-exceptions.filter.js';
import { createValidationPipe } from './validation.js';

// ---- the real application, without touching a database (liveness and framework errors only) ----

describe('application pipeline (no database)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await createApp(
      parseConfig({
        APP_ENV: 'test',
        DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/afro_test_unused',
        BODY_LIMIT_BYTES: '2048',
      }),
    );
  });
  afterAll(async () => {
    await app.close();
  });

  it('GET /health is live without a database and carries a request id', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes a safe incoming request id and replaces an unsafe one', async () => {
    const safe = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'client-supplied-12345' },
    });
    expect(safe.headers['x-request-id']).toBe('client-supplied-12345');
    const unsafe = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'bad id with spaces' },
    });
    expect(unsafe.headers['x-request-id']).not.toBe('bad id with spaces');
  });

  it('returns the documented error body for unknown routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({ code: 'not_found' });
    expect(typeof body.message).toBe('string');
    expect(body.requestId).toBe(res.headers['x-request-id']);
    expect(Object.keys(body).sort()).toEqual(['code', 'message', 'requestId']);
    expect(res.body).not.toMatch(/Cannot GET|stack|at .*\.js/);
  });

  it('rejects malformed JSON with a stable code, not a framework message', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/health',
      headers: { 'content-type': 'application/json' },
      payload: '{"broken":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'bad_request' });
  });

  it('rejects oversized bodies with 413 payload_too_large', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/health',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ blob: 'x'.repeat(4096) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'payload_too_large' });
  });

  it('sets security headers and no CORS headers for unknown origins', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://evil.example' },
    });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

// ---- validation pipe + exception filter on a throwaway controller ----

class CreateThingDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  name!: string;

  @IsInt()
  @Min(1)
  quantity!: number;
}

class PgError extends Error {
  code = '23505';
  constraint = 'secret_constraint_name';
}

@Controller('things')
class ThingsController {
  @Post()
  create(@Body() body: CreateThingDto): CreateThingDto {
    return body;
  }
  @Get('boom')
  boom(): never {
    throw new TypeError('internal detail /srv/app/secret.ts');
  }
  @Get('duplicate')
  duplicate(): never {
    throw new PgError('duplicate key value violates unique constraint');
  }
}

@Module({ controllers: [ThingsController] })
class ThingsModule {}

describe('validation pipe and error filter', () => {
  let app: NestFastifyApplication;
  beforeAll(async () => {
    app = await NestFactory.create<NestFastifyApplication>(ThingsModule, new FastifyAdapter(), {
      logger: false,
    });
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('accepts a valid body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/things',
      payload: { name: 'garri', quantity: 2 },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ name: 'garri', quantity: 2 });
  });

  it('reports every invalid field without echoing submitted values', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/things',
      payload: { name: '', quantity: 0 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ code: string; details: { field: string; rule: string }[] }>();
    expect(body.code).toBe('validation_failed');
    expect(body.details.map((d) => d.field).sort()).toEqual(['name', 'quantity']);
    expect(body.details.every((d) => d.rule.length > 0)).toBe(true);
  });

  it('does not echo a rejected value back to the client', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/things',
      payload: { name: 'this-is-a-far-too-long-secret-name', quantity: 1 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('far-too-long-secret-name');
  });

  it('rejects unknown properties (mass-assignment guard)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/things',
      payload: { name: 'ok', quantity: 1, businessId: 'someone-elses' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ details: { field: string }[] }>().details[0]?.field).toBe('businessId');
  });

  it('does not coerce wrong types', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/things',
      payload: { name: 'ok', quantity: '5' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('hides internal errors behind internal_error', async () => {
    const res = await app.inject({ method: 'GET', url: '/things/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'internal_error' });
    expect(res.body).not.toContain('secret.ts');
  });

  it('maps database errors to documented codes without leaking constraint names', async () => {
    const res = await app.inject({ method: 'GET', url: '/things/duplicate' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'conflict' });
    expect(res.body).not.toContain('secret_constraint_name');
  });
});
