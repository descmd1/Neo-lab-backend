import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COST_FIELD_NAMES } from '../../src/modules/auth/cost-redaction.interceptor.js';

/**
 * DRIFT GUARD for the cost and margin redaction policy (D-012, D-076).
 *
 * The response redactor removes cost by property NAME. A new response field that carries cost, margin or value under
 * a name that is not on COST_FIELD_NAMES would reach an Attendant unnoticed. This test reads the places where
 * response shapes are declared, finds every property whose name looks like business money or coverage, and fails
 * until each one is either on COST_FIELD_NAMES or on the reviewed list below WITH A REASON.
 *
 * Two sources are read: (1) the TypeScript declarations of response, domain and DTO shapes, and (2) the committed
 * OpenAPI document (its schemas are empty of cost fields today, so this half only matters when a typed response
 * schema is added; it is the guard against documenting a cost field the redactor does not know).
 */
const root = path.resolve(import.meta.dirname, '../..');
const SUSPICIOUS = /cost|margin|profit|valuation|value|worth|paid|coverage/i;

/** Suspicious-looking names that are NOT cost, each with why. Adding one is a reviewed decision. */
const REVIEWED_NOT_COST: Record<string, string> = {
  value: 'generic name for a scalar (validators, parsers), not a money field',
  costUnknown: 'boolean flag in the stock projection; carries no amount, not returned to clients',
  costable: 'boolean flag in the stock projection; no amount, not returned to clients',
  valued: 'boolean flag in the stock projection; no amount, not returned to clients',
  costs: 'internal map in the stock projection; never a response property',
  usedCostMinor: 'internal accumulator in the money calculation; never a response property',
  cost: 'container key in internal domain/report types; reports need report.view (Owner, Manager)',
  margin: 'report container key; reports need report.view (Owner, Manager)',
  stockValue: 'report container key; reports need report.view (Owner, Manager)',
  forbidUnknownValues: 'validation pipe option, not a response field',
  useValue: 'NestJS provider option, not a response field',
};

const SHAPE_FILES = [
  'src/modules/reports/domain/costing-report.ts',
  'src/modules/reports/reports.types.ts',
  'src/modules/reports/reports.service.ts',
  'src/modules/inventory/domain/contract.ts',
  'src/modules/inventory/domain/projection.ts',
  'src/modules/inventory/domain/money.ts',
  'src/modules/inventory/schemas.ts',
  'src/modules/inventory/inventory.service.ts',
  'src/app.module.ts',
  'src/platform/http/validation.ts',
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** every `name:` / `name?:` declaration or object-literal key in a TypeScript file */
function declaredNames(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  // at a line start, or after { ; , (  so that a one-line `{ a: 1, b: 2 }` or `interface X { a: number }` is read too
  for (const m of text.matchAll(
    /(?:^|[{;,(])[ \t]*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gm,
  ))
    out.push(m[1] ?? '');
  return out;
}

function openApiPropertyNames(): string[] {
  const doc = JSON.parse(readFileSync(path.join(root, 'openapi', 'openapi.json'), 'utf8')) as {
    components: { schemas: Record<string, unknown> };
  };
  const names = new Set<string>();
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) {
      x.forEach(visit);
      return;
    }
    if (x !== null && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      if (o.properties !== null && typeof o.properties === 'object') {
        for (const k of Object.keys(o.properties)) names.add(k);
      }
      Object.values(o).forEach(visit);
    }
  };
  visit(doc.components.schemas);
  return [...names];
}

describe('cost and margin redaction drift guard', () => {
  it('lists every cost and margin field name the product reports (and the six from the costing report)', () => {
    for (const name of [
      'costOfGoodsSoldMinor',
      'grossMarginMinor',
      'grossMarginBps',
      'costedSalesMinor',
      'uncostedSalesMinor',
      'coverageBps',
    ]) {
      expect(COST_FIELD_NAMES.has(name), name).toBe(true);
    }
  });

  it('every suspicious property name in a response, domain or DTO declaration is redacted or reviewed', () => {
    const files = [
      ...SHAPE_FILES.map((f) => path.join(root, f)),
      ...walk(path.join(root, 'src', 'modules')).filter(
        (f) => /[\\/]dto[\\/][^\\/]+\.ts$/.test(f) && !f.endsWith('.test.ts'),
      ),
    ];
    const unknown: Record<string, string[]> = {};
    for (const file of files) {
      for (const name of declaredNames(file)) {
        if (!SUSPICIOUS.test(name)) continue;
        if (COST_FIELD_NAMES.has(name) || REVIEWED_NOT_COST[name] !== undefined) continue;
        (unknown[path.relative(root, file)] ??= []).push(name);
      }
    }
    // A failure means: the new field leaks cost unless it is added to COST_FIELD_NAMES
    // (src/modules/auth/cost-redaction.interceptor.ts), or it is harmless and goes on REVIEWED_NOT_COST with a reason.
    expect(unknown).toEqual({});
  });

  it('every suspicious property in the OpenAPI document is redacted or reviewed', () => {
    const unknown = openApiPropertyNames().filter(
      (n) => SUSPICIOUS.test(n) && !COST_FIELD_NAMES.has(n) && REVIEWED_NOT_COST[n] === undefined,
    );
    expect(unknown).toEqual([]);
  });

  it('the reviewed list holds no name that is also redacted (it would hide a mistake)', () => {
    expect(Object.keys(REVIEWED_NOT_COST).filter((n) => COST_FIELD_NAMES.has(n))).toEqual([]);
  });

  it('the guard can fail: a fresh money-looking name is reported', () => {
    // mutation check: the same rule applied to a made-up name must flag it
    const fresh = 'projectedProfitMinor';
    expect(
      SUSPICIOUS.test(fresh) &&
        !COST_FIELD_NAMES.has(fresh) &&
        REVIEWED_NOT_COST[fresh] === undefined,
    ).toBe(true);
  });
});
