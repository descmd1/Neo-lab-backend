import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import {
  COST_FIELD_NAMES,
  CostRedactionInterceptor,
  stripCostFields,
} from './cost-redaction.interceptor.js';
import type { Role } from './rbac/permissions.js';

describe('stripCostFields', () => {
  it('removes every listed cost field', () => {
    const input = Object.fromEntries([...COST_FIELD_NAMES].map((k) => [k, 100]));
    expect(stripCostFields({ name: 'Rice', ...input })).toEqual({ name: 'Rice' });
  });

  it('removes them at any depth, including inside arrays', () => {
    const body = {
      items: [
        { id: 1, name: 'Yam', costMinor: 500, nested: { unitCostMinor: 5, keep: true } },
        { id: 2, lines: [{ marginMinor: 1, qty: 3 }] },
      ],
      page: { stockValueMinor: 99, total: 2 },
    };
    expect(stripCostFields(body)).toEqual({
      items: [
        { id: 1, name: 'Yam', nested: { keep: true } },
        { id: 2, lines: [{ qty: 3 }] },
      ],
      page: { total: 2 },
    });
  });

  it('keeps price (selling price is not cost), counts and zero/false/null values', () => {
    const body = { priceMinor: 1200, quantity: 0, active: false, note: null };
    expect(stripCostFields(body)).toEqual(body);
  });

  it('strips cost fields even when the value is zero or null', () => {
    expect(stripCostFields({ costMinor: 0, marginMinor: null, ok: 1 })).toEqual({ ok: 1 });
  });

  it('passes primitives, null and Dates through untouched', () => {
    const d = new Date('2026-01-01T00:00:00Z');
    expect(stripCostFields(null)).toBeNull();
    expect(stripCostFields('x')).toBe('x');
    expect(stripCostFields(7)).toBe(7);
    expect(stripCostFields(d)).toBe(d);
    expect(stripCostFields({ at: d })).toEqual({ at: d });
  });

  it('passes binary bodies (product photos) through as the same bytes', () => {
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    expect(stripCostFields(photo)).toBe(photo);
    expect(stripCostFields({ photo })).toEqual({ photo });
  });

  it('does not mutate its input', () => {
    const body = { costMinor: 1, inner: { totalCostMinor: 2, x: 1 } };
    const copy = structuredClone(body);
    stripCostFields(body);
    expect(body).toEqual(copy);
  });

  it('does not recurse forever on very deep input', () => {
    let deep: Record<string, unknown> = { costMinor: 1 };
    for (let i = 0; i < 200; i++) deep = { child: deep };
    expect(() => stripCostFields(deep)).not.toThrow();
  });

  it('the field list names are all non-empty and camelCase', () => {
    for (const name of COST_FIELD_NAMES) expect(name).toMatch(/^[a-z][A-Za-z]+$/);
  });
});

describe('CostRedactionInterceptor', () => {
  const body = { id: 1, costMinor: 500, priceMinor: 900 };

  function run(role: Role | undefined): Promise<unknown> {
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ auth: role === undefined ? undefined : { role } }),
      }),
    } as unknown as ExecutionContext;
    const handler: CallHandler = { handle: () => of(body) };
    return lastValueFrom(new CostRedactionInterceptor().intercept(context, handler));
  }

  it('strips cost for an attendant', async () => {
    expect(await run('attendant')).toEqual({ id: 1, priceMinor: 900 });
  });

  it.each(['owner', 'manager'] as const)('leaves the response whole for %s', async (role) => {
    expect(await run(role)).toEqual(body);
  });

  it('leaves unauthenticated (public) responses alone', async () => {
    expect(await run(undefined)).toEqual(body);
  });
});
