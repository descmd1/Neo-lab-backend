import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { resolveError } from './all-exceptions.filter.js';
import { ApiException, ERROR_CODES, IMMUTABLE_SQLSTATE, mapDatabaseError } from './errors.js';

const pgError = (code: string): Error & { code: string; detail: string; constraint: string } =>
  Object.assign(new Error('duplicate key value violates unique constraint "product_sku_key"'), {
    code,
    detail: 'Key (business_id, sku)=(abc, X1) already exists.',
    constraint: 'product_sku_key',
  });

describe('mapDatabaseError', () => {
  it.each([
    ['23505', 'conflict'],
    ['23503', 'invalid_reference'],
    ['23514', 'constraint_violation'],
    ['23502', 'constraint_violation'],
    ['22003', 'constraint_violation'],
    ['22P02', 'bad_request'],
    [IMMUTABLE_SQLSTATE, 'immutable_record'],
    ['40001', 'service_unavailable'],
    ['40P01', 'service_unavailable'],
    ['08006', 'service_unavailable'],
    ['57014', 'service_unavailable'],
  ])('maps SQLSTATE %s to %s', (sqlstate, expected) => {
    expect(mapDatabaseError(pgError(sqlstate))).toBe(expected);
  });

  it('does not translate unknown or non-database errors', () => {
    expect(mapDatabaseError(pgError('XX000'))).toBeUndefined();
    expect(mapDatabaseError(new Error('boom'))).toBeUndefined();
    expect(mapDatabaseError('23505')).toBeUndefined();
    expect(mapDatabaseError(null)).toBeUndefined();
  });
});

describe('resolveError', () => {
  it('passes ApiException through with its details', () => {
    const r = resolveError(
      new ApiException('validation_failed', undefined, [
        { field: 'name', rule: 'isNotEmpty', message: 'name should not be empty' },
      ]),
    );
    expect(r).toMatchObject({ code: 'validation_failed', unexpected: false });
    expect(r.details).toHaveLength(1);
  });

  it('maps framework HTTP exceptions to stable codes with fixed messages', () => {
    expect(resolveError(new NotFoundException('Cannot GET /x'))).toMatchObject({
      code: 'not_found',
      message: ERROR_CODES.not_found.message,
    });
    expect(resolveError(new ForbiddenException('internal reason'))).toMatchObject({
      code: 'forbidden',
      message: ERROR_CODES.forbidden.message,
    });
    expect(resolveError(new BadRequestException('x')).code).toBe('bad_request');
  });

  it('maps database errors without leaking constraint names or row data', () => {
    const r = resolveError(pgError('23505'));
    expect(r.code).toBe('conflict');
    const serialised = JSON.stringify(r);
    expect(serialised).not.toContain('product_sku_key');
    expect(serialised).not.toContain('abc');
  });

  it.each(['40001', '40P01'])('answers %s as a retryable 503, and logs it', (sqlstate) => {
    const r = resolveError(pgError(sqlstate));
    expect(r).toEqual({
      code: 'service_unavailable',
      message: ERROR_CODES.service_unavailable.message,
      unexpected: true,
    });
    expect(ERROR_CODES[r.code].status).toBe(503);
  });

  it('maps fastify client errors by status code', () => {
    expect(resolveError(Object.assign(new Error('too big'), { statusCode: 413 })).code).toBe(
      'payload_too_large',
    );
    expect(resolveError(Object.assign(new Error('media'), { statusCode: 415 })).code).toBe(
      'unsupported_media_type',
    );
    expect(resolveError(Object.assign(new Error('json'), { statusCode: 400 })).code).toBe(
      'bad_request',
    );
  });

  it('turns anything else into a generic, loggable internal error', () => {
    const r = resolveError(new TypeError('Cannot read properties of undefined (reading "x")'));
    expect(r).toEqual({
      code: 'internal_error',
      message: ERROR_CODES.internal_error.message,
      unexpected: true,
    });
    expect(resolveError('string thrown').code).toBe('internal_error');
  });

  it('flags database unavailability as unexpected so it is logged', () => {
    expect(resolveError(pgError('08006'))).toMatchObject({
      code: 'service_unavailable',
      unexpected: true,
    });
  });
});

describe('error code catalogue', () => {
  it('has a unique, valid HTTP status and a plain-English message for every code', () => {
    for (const [code, def] of Object.entries(ERROR_CODES)) {
      expect(def.status, code).toBeGreaterThanOrEqual(400);
      expect(def.status, code).toBeLessThan(600);
      expect(def.message.length, code).toBeGreaterThan(10);
    }
  });
});
