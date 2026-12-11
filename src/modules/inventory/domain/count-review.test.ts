import { describe, expect, it } from 'vitest';
import {
  changesSince,
  confirmationEventId,
  COUNT_REVIEW_STALE_AFTER_HOURS,
  isServerReservedEventId,
  staleReasons,
  trimDecimal,
  uuidV5,
} from './count-review.js';
import type { StockEvent } from './contract.js';

describe('count review rules (DEF-028, D-067)', () => {
  it('the stale threshold is the one central setting: 24 hours (decision 13)', () => {
    expect(COUNT_REVIEW_STALE_AFTER_HOURS).toBe(24);
  });

  it('uuidV5 matches the RFC test vector', () => {
    // RFC 9562 / Python uuid.uuid5(NAMESPACE_DNS, 'www.example.com')
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
  });

  it('confirmation event ids are deterministic, case-insensitive and distinct per business, review and product', () => {
    const b = '11111111-1111-4111-8111-111111111111';
    const r = '22222222-2222-4222-8222-222222222222';
    const p = '33333333-3333-4333-8333-333333333333';
    const id = confirmationEventId(b, r, p);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(confirmationEventId(b.toUpperCase(), r.toUpperCase(), p.toUpperCase())).toBe(id);
    const other = '44444444-4444-4444-8444-444444444444';
    expect(
      new Set([
        id,
        confirmationEventId(other, r, p),
        confirmationEventId(b, other, p),
        confirmationEventId(b, r, other),
      ]).size,
    ).toBe(4);
  });

  it('confirmation event ids are server-reserved; random (version 4) ids are not', () => {
    const id = confirmationEventId(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    );
    expect(isServerReservedEventId(id)).toBe(true);
    expect(isServerReservedEventId(id.toUpperCase())).toBe(true);
    expect(isServerReservedEventId('9f1c2a3b-4d5e-4f60-8a7b-1c2d3e4f5a6b')).toBe(false);
  });

  it('trims PostgreSQL numeric text to an exact decimal string', () => {
    expect(
      ['7.000000', '0.125000', '-2.250000', '1000000.000000', '0.000000', '-0.000000', '12'].map(
        trimDecimal,
      ),
    ).toEqual(['7', '0.125', '-2.25', '1000000', '0', '0', '12']);
  });

  it('age and movement are separate reasons; both can apply', () => {
    const now = new Date('2026-12-11T12:00:00Z');
    expect(staleReasons(['2026-12-11T11:00:00Z'], [0], now)).toEqual([]);
    expect(staleReasons(['2026-12-10T11:59:59Z'], [0], now)).toEqual(['age_threshold_exceeded']);
    expect(staleReasons(['2026-12-10T12:00:00Z'], [0], now)).toEqual([]); // exactly 24 h is not more than 24 h
    expect(staleReasons(['2026-12-11T11:00:00Z'], [0, 2], now)).toEqual([
      'stock_movement_detected',
    ]);
    expect(staleReasons(['2026-12-09T00:00:00Z', '2026-12-11T11:00:00Z'], [1], now)).toEqual([
      'age_threshold_exceeded',
      'stock_movement_detected',
    ]);
  });

  it('changes since counting count only later events of that product', () => {
    const ev = (id: string, type: string, productId: string, occurredAt: string, payload: object) =>
      ({
        id,
        type,
        productId,
        occurredAt,
        payload,
        businessId: 'b',
        deviceId: 'd',
        userId: 'u',
      }) as unknown as StockEvent;
    const events = [
      ev('e1', 'sale', 'p', '2026-12-11T09:00:00.000Z', { qtyBase: 5 }), // before the count
      ev('e2', 'sale', 'p', '2026-12-11T11:00:00.000Z', { qtyBase: 1.5 }),
      ev('e3', 'stock_in', 'p', '2026-12-11T11:30:00.000Z', { qtyBase: 10 }),
      ev('e4', 'sale', 'q', '2026-12-11T11:40:00.000Z', { qtyBase: 3 }), // another product
    ];
    const deltas = new Map([
      ['e2', -1.5],
      ['e3', 10],
    ]);
    expect(changesSince(events, deltas, 'p', '2026-12-11T10:00:00.000Z')).toEqual({
      salesBase: '1.5',
      otherMovementsBase: '10',
      movementCount: 2,
      lastMovementAt: '2026-12-11T11:30:00.000Z',
    });
    expect(changesSince(events, deltas, 'p', '2026-12-11T12:00:00.000Z')).toEqual({
      salesBase: '0',
      otherMovementsBase: '0',
      movementCount: 0,
    });
  });
});
