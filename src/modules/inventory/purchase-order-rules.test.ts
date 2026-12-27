import { describe, expect, it } from 'vitest';
import {
  assertTransition,
  shapeProblems,
  type StoredPurchaseOrder,
} from './purchase-order-rules.js';
import type { PurchaseOrderInput } from './schemas.js';

const line = { productId: 'AAAA', unitId: 'BBBB', qty: 2 };
const next = (extra: Partial<PurchaseOrderInput> = {}): PurchaseOrderInput => ({
  id: 'po',
  supplierId: 'SSSS',
  status: 'draft',
  lines: [line],
  ...extra,
});
const stored = (status: StoredPurchaseOrder['status']): StoredPurchaseOrder => ({
  supplierId: 'ssss',
  status,
  lines: [{ productId: 'aaaa', unitId: 'bbbb', qty: 2 }],
  expectedAt: null,
  receivedAt: null,
});

describe('purchase-order rules', () => {
  it('treats ids that differ only in letter case as the same content', () => {
    expect(() => {
      assertTransition(stored('received'), next({ status: 'received' }));
    }).not.toThrow();
  });

  it('refuses a change to a closed order', () => {
    expect(() => {
      assertTransition(
        stored('cancelled'),
        next({ status: 'cancelled', expectedAt: '2027-01-01' }),
      );
    }).toThrow(/cannot be changed/);
  });

  it('finds a repeated line, an empty sent order and a stray received time', () => {
    expect(
      shapeProblems(next({ lines: [line, { ...line, productId: 'aaaa' }] })).map((p) => p.rule),
    ).toEqual(['duplicate_line']);
    expect(shapeProblems(next({ status: 'sent', lines: [] })).map((p) => p.rule)).toEqual([
      'required',
    ]);
    expect(shapeProblems(next({ receivedAt: '2026-01-01T00:00:00Z' })).map((p) => p.rule)).toEqual([
      'not_received',
    ]);
    expect(shapeProblems(next({ lines: [] }))).toEqual([]);
  });
});
