import { createHash } from 'node:crypto';
import type { CountStaleReason, StockEvent } from './contract.js';
import { quantityString } from './decimal.js';

/**
 * Stock count review (DEF-028, D-067): the rules that do not need the database.
 */

/**
 * Stale-count policy (decision 13): the ONE central setting. A review is stale when more than this
 * many hours have passed since its earliest line was counted. Returned in every review as
 * `staleThresholdHours`; the phone has no copy of its own.
 */
export const COUNT_REVIEW_STALE_AFTER_HOURS = 24;

/** Fixed namespace of the confirmation event ids. Never change it: ids already stored depend on it. */
export const COUNT_REVIEW_EVENT_NAMESPACE = '6f1d3c2a-8b4e-5a7f-9c0d-2e1b4a6c8d90';

function uuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

/** RFC 9562 UUIDv5 (SHA-1, name-based). */
export function uuidV5(name: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(Buffer.concat([uuidBytes(namespace), Buffer.from(name, 'utf8')]))
    .digest();
  const b = hash.subarray(0, 16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x50; // version 5
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80; // RFC variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Decision 10: the id of the count event a confirmation posts for one line. Deterministic, so a
 * repeated or concurrent confirmation can never insert a second set (the database refuses the id).
 * The business is part of the name, so two businesses can never produce the same event id.
 */
export function confirmationEventId(
  businessId: string,
  reviewId: string,
  productId: string,
): string {
  return uuidV5(
    `${businessId.toLowerCase()}:${reviewId.toLowerCase()}:${productId.toLowerCase()}`,
    COUNT_REVIEW_EVENT_NAMESPACE,
  );
}

/**
 * Confirmation event ids are UUIDv5 (name-based) and the server's alone: a client event with a
 * version-5 id is refused, so nobody can take a confirmation's id in advance and block it. The
 * phone generates version-4 ids.
 */
export function isServerReservedEventId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-5/i.test(id);
}

/** An exact decimal string from PostgreSQL numeric text ("7.000000" -> "7", "-0.500000" -> "-0.5"). */
export function trimDecimal(s: string): string {
  if (!s.includes('.')) return s === '-0' ? '0' : s;
  const t = s.replace(/0+$/, '').replace(/\.$/, '');
  return t === '-0' || t === '' ? '0' : t;
}

export interface LineChanges {
  salesBase: string;
  otherMovementsBase: string;
  movementCount: number;
  lastMovementAt?: string;
}

/**
 * What happened to one product after it was counted: every stored event of the product that
 * replays after `countedAt` (sale, void, delivery, spoilage, adjustment or another count). Sales are
 * summed in base units; other movements by the size of their change (from the server's replay).
 */
export function changesSince(
  events: readonly StockEvent[],
  deltas: ReadonlyMap<string, number>,
  productId: string,
  countedAt: string,
): LineChanges {
  const t = Date.parse(countedAt);
  let sales = 0;
  let other = 0;
  let count = 0;
  let last: string | undefined;
  for (const e of events) {
    if (e.productId !== productId || Date.parse(e.occurredAt) <= t) continue;
    count += 1;
    if (e.type === 'sale') sales += e.payload.qtyBase;
    else other += Math.abs(deltas.get(e.id) ?? 0);
    if (last === undefined || e.occurredAt > last) last = e.occurredAt;
  }
  return {
    salesBase: quantityString(sales),
    otherMovementsBase: quantityString(other),
    movementCount: count,
    ...(last !== undefined ? { lastMovementAt: last } : {}),
  };
}

/** Decision 13: the reasons a review is stale now (empty when it is not). */
export function staleReasons(
  countedAts: readonly string[],
  movementCounts: readonly number[],
  now: Date,
): CountStaleReason[] {
  const reasons: CountStaleReason[] = [];
  const earliest = Math.min(...countedAts.map((c) => Date.parse(c)));
  if (now.getTime() - earliest > COUNT_REVIEW_STALE_AFTER_HOURS * 3_600_000)
    reasons.push('age_threshold_exceeded');
  if (movementCounts.some((n) => n > 0)) reasons.push('stock_movement_detected');
  return reasons;
}
