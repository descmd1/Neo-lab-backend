import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type RawBuilder } from 'kysely';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { claimIdempotencyKey } from '../../platform/database/idempotency.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException, isPgError } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService, type AuditAction, type AuditMetadata } from '../auth/audit.service.js';
import { can, type Permission } from '../auth/rbac/permissions.js';
import type {
  Batch,
  BulkCreateResult,
  BulkRejectCode,
  Conflict,
  ConflictResolution,
  CostHistoryPoint,
  CountReview,
  CountReviewLine,
  CountReviewStatus,
  CountVarianceLine,
  ExpiredStockApproval,
  ProductWithUnits,
  PullResponse,
  PurchaseOrder,
  PushEventsResponse,
  StockEvent,
  StockEventType,
  StockLevel,
  StockMovement,
  Supplier,
  Unit,
} from './domain/contract.js';
import { quantityString } from './domain/decimal.js';
import { computeAlertConditions, type AlertCondition } from './domain/alert-conditions.js';
import {
  changesSince,
  confirmationEventId,
  COUNT_REVIEW_STALE_AFTER_HOURS,
  isServerReservedEventId,
  staleReasons,
  trimDecimal,
} from './domain/count-review.js';
import { localDate } from './domain/dates.js';
import { minorToNumber } from './domain/money.js';
import {
  allBatches,
  allocationCost,
  BACKDATE_TOLERANCE_MS,
  baseUnit,
  fromBase,
  isExpiredAt,
  onHand,
  round6,
  project,
  sortEvents,
  stockLevels,
  type ProjectionState,
} from './domain/projection.js';
import { StockEventCache } from './event-cache.js';
import {
  stockEventSchema,
  type CountReviewRequestInput,
  type ParsedStockEvent,
  type ProductBulkInput,
  type ProductCreateInput,
  type ProductPatchInput,
  type PurchaseOrderInput,
  type SupplierInput,
  type UnitInput,
} from './schemas.js';
import {
  assertTransition,
  referenceProblems,
  shapeProblems,
  type StoredPurchaseOrder,
} from './purchase-order-rules.js';
import {
  duplicateNameError,
  duplicateNameMessage,
  lockProductNames,
  productNameHolder,
} from './product-names.js';
import { saleTotalMatches } from './domain/sale-total.js';

const PWA_EVENT_TYPES: readonly StockEventType[] = [
  'stock_in',
  'sale',
  'sale_void',
  'adjustment',
  'spoilage',
  'count',
];

/** Which permission (decision D-012) each event type needs. */
const EVENT_PERMISSION: Record<StockEventType, Permission> = {
  sale: 'sale.record',
  sale_void: 'sale.record',
  stock_in: 'stock.in',
  spoilage: 'stock.spoilage',
  adjustment: 'stock.adjust',
  count: 'count.submit',
};

/**
 * An attendant may undo their own sale for this long; anything else needs record.archive.
 * The window is judged on the SERVER's clock (`received_at` of the sale and of the void), because a
 * device clock is under the device owner's control. The device's own times can only make the rule
 * stricter, never looser (see `checkAttendantVoid`).
 */
const OWN_VOID_WINDOW_MS = 10 * 60_000;
/** A void whose device time is this much older than the server's receipt time was queued offline. */
const VOID_QUEUED_AFTER_MS = 60_000;
/**
 * The longest a queued (offline) attendant void may lag the sale it undoes, measured on the
 * server's clock. Same 24 h as the D-064 backdating tolerance.
 */
const OFFLINE_VOID_MAX_SERVER_GAP_MS = BACKDATE_TOLERANCE_MS;

/** What validation needs to know about a stored (or same-push) sale to judge a void of it. */
interface SaleRef {
  userId: string;
  /** device time, as sent */
  occurredAt: string;
  /** server time, when the sale was stored */
  receivedAt: string;
  /** the device the sale was pushed from (taken from the session, never from the payload) */
  deviceId: string;
  productId: string | null;
}

type VoidDenialReason =
  | 'not_own_sale'
  | 'device_window'
  | 'server_window'
  | 'other_device'
  | 'offline_cap'
  | 'retry_after_denial';

/** Per-push facts the attendant void rule needs besides the event and the sale. */
interface VoidContext {
  /** the server's single clock reading for this push */
  receivedAt: Date;
  /** accepted offline voids (flagged for review after the insert) */
  offlineVoids: Set<string>;
  /** sales this user already had a void refused for (from the audit log) */
  deniedBefore: Set<string>;
}

interface EventProblem {
  code: string;
  message: string;
  /** set for a refused attendant void: audited as sync.void_denied */
  voidDenial?: { saleEventId: string; reason: VoidDenialReason };
}

export interface BusinessInfo {
  id: string;
  currency: string;
  timezone: string;
  minorExponent: number;
}

export interface StockPositions {
  business: BusinessInfo;
  products: ProductWithUnits[];
  /** the replayed log and its state, for the exact costing reports (D-005) */
  events: StockEvent[];
  state: ProjectionState;
  onHandBase(productId: string): number;
  nearestExpiry(productId: string): string | undefined;
}

interface Snapshot {
  business: BusinessInfo;
  products: ProductWithUnits[];
  events: StockEvent[];
  state: ProjectionState;
}

function iso(d: Date | string | null | undefined): string | undefined {
  if (d === null || d === undefined) return undefined;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

function num(v: string | number | null | undefined): number {
  return v === null || v === undefined ? 0 : Number(v);
}

function opt<T>(v: T | null | undefined): T | undefined {
  return v ?? undefined;
}

/**
 * An upsert by client-supplied id that names a row of ANOTHER business is stopped by row-level
 * security (SQLSTATE 42501, "new row violates row-level security policy"). To this caller that row
 * does not exist, so answer 404 like every other by-id route (Prompt 9 finding F-1) instead of a
 * 500. Only that one error on these upserts is translated; the policy itself is unchanged.
 */
async function foreignRowAsNotFound<T>(statement: Promise<T>): Promise<T> {
  try {
    return await statement;
  } catch (err) {
    if (isPgError(err) && err.code === '42501') throw new ApiException('not_found');
    throw err;
  }
}

/** What a catalogue/supplier change records in the audit log (ids and field names only, no values). */
interface AuditNote {
  action: AuditAction;
  metadata: AuditMetadata;
}

@Injectable()
export class InventoryService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly cache: StockEventCache,
  ) {}

  // -------------------------------------------------------------------------------------------
  // reading
  // -------------------------------------------------------------------------------------------

  private async business(trx: Tx, businessId: string): Promise<BusinessInfo> {
    const b = await trx
      .selectFrom('business')
      .innerJoin('currency', 'currency.code', 'business.currency')
      .select([
        'business.id',
        'business.currency',
        'business.timezone',
        'currency.minor_unit_exponent',
      ])
      .where('business.id', '=', businessId)
      .executeTakeFirst();
    if (b === undefined) throw new ApiException('unauthenticated');
    return {
      id: b.id,
      currency: b.currency.trim(),
      timezone: b.timezone,
      minorExponent: b.minor_unit_exponent,
    };
  }

  private async loadProducts(trx: Tx): Promise<ProductWithUnits[]> {
    const rows = await trx
      .selectFrom('product')
      .leftJoin('category', 'category.id', 'product.category_id')
      .select([
        'product.id',
        'product.name',
        'product.sku',
        'product.reorder_level',
        'product.is_favourite',
        'product.photo_url',
        'product.archived_at',
        'product.updated_at',
        'category.name as category_name',
      ])
      .orderBy('product.name')
      .execute();
    const units = await trx
      .selectFrom('unit')
      .selectAll()
      .where('active', '=', true)
      .orderBy('factor')
      .orderBy('label')
      .execute();
    const byProduct = new Map<string, Unit[]>();
    for (const u of units) {
      const list = byProduct.get(u.product_id) ?? [];
      list.push({
        id: u.id,
        productId: u.product_id,
        name: u.label,
        factor: num(u.factor),
        isBase: u.is_base,
        sellPriceMinor: u.default_price_minor === null ? undefined : num(u.default_price_minor),
        isDefaultSale: u.is_default_sale,
        allowFraction: u.allow_fraction,
      });
      byProduct.set(u.product_id, list);
    }
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category_name ?? '',
      photoUrl: opt(r.photo_url),
      sku: opt(r.sku),
      reorderLevelBase: num(r.reorder_level),
      isFavourite: r.is_favourite,
      deletedAt: iso(r.archived_at),
      updatedAt: iso(r.updated_at) ?? new Date(0).toISOString(),
      units: byProduct.get(r.id) ?? [],
    }));
  }

  /** The stock events of the current business with `seq` above `afterSeq`, in replay order. */
  private async loadEventRows(trx: Tx, afterSeq?: string) {
    let q = trx
      .selectFrom('stock_event')
      .select([
        'id',
        'business_id',
        'type',
        'product_id',
        'device_id',
        'user_id',
        'occurred_at',
        'received_at',
        'seq',
        'payload',
      ])
      .where('type', 'in', PWA_EVENT_TYPES);
    if (afterSeq !== undefined) q = q.where('seq', '>', afterSeq);
    const rows = await q.orderBy('occurred_at').orderBy('id').execute();
    return rows.map((r) => ({
      seq: r.seq,
      event: {
        id: r.id,
        type: r.type,
        businessId: r.business_id,
        productId: r.product_id ?? '',
        deviceId: r.device_id,
        userId: r.user_id,
        occurredAt: r.occurred_at.toISOString(),
        receivedAt: r.received_at.toISOString(),
        payload: r.payload,
      } as StockEvent,
    }));
  }

  /** The whole stock log, from the cache where nothing has been added (D-081). Read only. */
  private log(trx: Tx, businessId: string) {
    return this.cache.read(trx, businessId, PWA_EVENT_TYPES, (t, after) =>
      this.loadEventRows(t, after),
    );
  }

  /** The expired-batch approvals of the business (RLS-scoped), by batch id (D-063). */
  private async loadApprovals(trx: Tx): Promise<Map<string, ExpiredStockApproval>> {
    const rows = await trx.selectFrom('expired_stock_approval').selectAll().execute();
    return new Map(
      rows.map((r): [string, ExpiredStockApproval] => [
        r.batch_id,
        {
          id: r.id,
          productId: r.product_id,
          batchId: r.batch_id,
          expiryDate:
            typeof r.expiry_date === 'string' ? r.expiry_date : localDate(r.expiry_date, 'UTC'),
          qtyRemainingBase: quantityString(Number(r.qty_remaining_base)),
          ...(r.note !== null ? { note: r.note } : {}),
          approvedByUserId: r.approved_by_user_id,
          approvedAt: r.approved_at.toISOString(),
        },
      ]),
    );
  }

  private async snapshot(trx: Tx, businessId: string): Promise<Snapshot> {
    const business = await this.business(trx, businessId);
    const products = await this.loadProducts(trx);
    const log = await this.log(trx, businessId);
    const approvals = await this.loadApprovals(trx);
    const state = log.state(`${business.timezone}:${[...approvals.keys()].sort().join(',')}`, () =>
      project(log.events, {
        timeZone: business.timezone,
        approvedExpiredBatchIds: new Set(approvals.keys()),
      }),
    );
    return { business, products, events: log.events, state };
  }

  private async loadConflicts(
    trx: Tx,
    since?: bigint,
    status?: 'open' | 'resolved',
  ): Promise<Conflict[]> {
    let q = trx.selectFrom('sync_conflict').selectAll();
    if (since !== undefined) q = q.where('change_seq', '>', since.toString());
    if (status !== undefined) q = q.where('status', '=', status);
    const ordered = q.orderBy('detected_at', 'desc').orderBy('id');
    // The full snapshot (and the plain list) show the newest 500, as the PWA always got. A delta
    // is never cut: the cursor moves past everything in it, so a cut would lose flags for good.
    const rows = await (since === undefined ? ordered.limit(500) : ordered).execute();
    return rows.map(toConflict);
  }

  private async loadSuppliers(trx: Tx, since?: bigint): Promise<Supplier[]> {
    let q = trx.selectFrom('supplier').selectAll();
    if (since !== undefined) q = q.where('change_seq', '>', since.toString());
    const rows = await q.orderBy('name').execute();
    return rows.map((s) => ({
      id: s.id,
      name: s.name,
      phone: opt(s.phone),
      leadTimeDays: s.lead_time_days,
      note: opt(s.note),
      updatedAt: iso(s.updated_at) ?? '',
    }));
  }

  private async loadPurchaseOrders(trx: Tx, since?: bigint): Promise<PurchaseOrder[]> {
    let q = trx.selectFrom('purchase_order').selectAll();
    if (since !== undefined) q = q.where('change_seq', '>', since.toString());
    const rows = await q.orderBy('created_at', 'desc').execute();
    return rows.map((p) => ({
      id: p.id,
      supplierId: p.supplier_id,
      status: p.status,
      lines: p.lines as PurchaseOrder['lines'],
      createdAt: iso(p.created_at) ?? '',
      expectedAt: opt(p.expected_at),
      receivedAt: iso(p.received_at),
      updatedAt: iso(p.updated_at) ?? '',
    }));
  }

  // -------------------------------------------------------------------------------------------
  // GET /sync/pull
  // -------------------------------------------------------------------------------------------

  /**
   * Without `since` (or with 0) the response is the complete business snapshot (`full: true`), as
   * the PWA expects. With `since` set to an earlier `changeCursor` only products (with their
   * units), suppliers, purchase orders and flags that changed after it are returned (`full:
   * false`); stock levels, batches and users are small and derived, so they are always complete.
   * Archived products arrive as products with `deletedAt`, which is the tombstone (D-015).
   */
  async pull(auth: AuthContext, since?: bigint): Promise<PullResponse> {
    const delta = since !== undefined && since > 0n;
    const res = await this.db.withBusiness(auth.businessId, async (trx) => {
      // the cursor is read first: anything committed while we read the rest is sent again next time
      const state = await trx
        .selectFrom('sync_state')
        .select(['last_seq', 'last_change_seq'])
        .where('business_id', '=', auth.businessId)
        .executeTakeFirst();
      const snap = await this.snapshot(trx, auth.businessId);
      const levels = new Map(stockLevels(snap.state).map((l) => [l.productId, l]));
      const stock: StockLevel[] = snap.products.map(
        (p) => levels.get(p.id) ?? { productId: p.id, qtyOnHandBase: 0, looseQtyBase: 0 },
      );
      let products = snap.products;
      if (delta) {
        const s = since.toString();
        const changed = new Set<string>([
          ...(
            await trx.selectFrom('product').select('id').where('change_seq', '>', s).execute()
          ).map((r) => r.id),
          ...(
            await trx.selectFrom('unit').select('product_id').where('change_seq', '>', s).execute()
          ).map((r) => r.product_id),
        ]);
        products = snap.products.filter((p) => changed.has(p.id));
      }
      const users = await trx
        .selectFrom('app_user')
        .select(['id', 'display_name', 'role'])
        .orderBy('display_name')
        .execute();
      const response: PullResponse = {
        cursor: state?.last_seq ?? '0',
        changeCursor: state?.last_change_seq ?? '0',
        serverTime: this.clock.now().toISOString(),
        full: !delta,
        products,
        stock,
        batches: allBatches(snap.state),
        conflicts: await this.loadConflicts(trx, delta ? since : undefined),
        suppliers: await this.loadSuppliers(trx, delta ? since : undefined),
        purchaseOrders: await this.loadPurchaseOrders(trx, delta ? since : undefined),
        users: users.map((u) => ({ id: u.id, name: u.display_name, role: u.role })),
      };
      return response;
    });
    return can(auth.role, 'cost.view') ? res : stripPull(res);
  }

  /** BE-13: the flags, newest first, optionally only open or only resolved ones. */
  async listConflicts(auth: AuthContext, status?: 'open' | 'resolved'): Promise<Conflict[]> {
    return this.db.withBusiness(auth.businessId, (trx) =>
      this.loadConflicts(trx, undefined, status),
    );
  }

  /** BE-11: stock of every product, from the same replay as the pull (cost stripped by role). */
  async stock(auth: AuthContext): Promise<StockLevel[]> {
    const levels = await this.db.withBusiness(auth.businessId, async (trx) => {
      const snap = await this.snapshot(trx, auth.businessId);
      const byProduct = new Map(stockLevels(snap.state).map((l) => [l.productId, l]));
      return snap.products.map(
        (p) => byProduct.get(p.id) ?? { productId: p.id, qtyOnHandBase: 0, looseQtyBase: 0 },
      );
    });
    return can(auth.role, 'cost.view')
      ? levels
      : levels.map((l) => {
          const rest = { ...l };
          delete rest.valueMinor;
          delete rest.lastCostPerBaseMinor;
          return rest;
        });
  }

  /** BE-11: the batches of one product (first-expiry-first-out order), cost stripped by role. */
  async stockBatches(auth: AuthContext, productId: string): Promise<Batch[]> {
    const batches = await this.db.withBusiness(auth.businessId, async (trx) => {
      await this.requireProduct(trx, productId);
      const snap = await this.snapshot(trx, auth.businessId);
      return allBatches(snap.state).filter((b) => b.productId === productId);
    });
    return can(auth.role, 'cost.view')
      ? batches
      : batches.map((b) => {
          const rest = { ...b };
          delete rest.costPerBaseMinor;
          return rest;
        });
  }

  /** The events of the given products with the audit columns, in replay order, plus their replay. */
  private async replayProducts(trx: Tx, businessId: string, productIds: string[]) {
    const rows = await trx
      .selectFrom('stock_event')
      .select([
        'id',
        'business_id',
        'type',
        'product_id',
        'device_id',
        'user_id',
        'occurred_at',
        'received_at',
        'seq',
        'payload',
      ])
      .where('type', 'in', PWA_EVENT_TYPES)
      .where('product_id', 'in', productIds)
      .execute();
    const meta = new Map(rows.map((r) => [r.id, r]));
    const ordered = sortEvents(
      rows.map(
        (r) =>
          ({
            id: r.id,
            type: r.type,
            businessId: r.business_id,
            productId: r.product_id ?? '',
            deviceId: r.device_id,
            userId: r.user_id,
            occurredAt: r.occurred_at.toISOString(),
            receivedAt: r.received_at.toISOString(),
            payload: r.payload,
          }) as StockEvent,
      ),
    );
    const business = await this.business(trx, businessId);
    const approvals = await this.loadApprovals(trx);
    const state = project(ordered, {
      timeZone: business.timezone,
      approvedExpiredBatchIds: new Set(approvals.keys()),
    });
    // a product with no events yet (e.g. a count review of a new product): nothing can be flagged
    const flags =
      rows.length === 0
        ? []
        : await trx
            .selectFrom('sync_conflict')
            .select('event_id')
            .where('kind', '=', 'out_of_order')
            .where(
              'event_id',
              'in',
              rows.map((r) => r.id),
            )
            .execute();
    return { ordered, meta, state, approvals, late: new Set(flags.map((f) => f.event_id)) };
  }

  /**
   * GET /stock/:productId/movements. Every recorded event of the product in replay order, with the
   * server's own result for it: signed change, FEFO batch allocations, and for a count the expected
   * stock at its replay position and the variance. Read-only: it re-derives, it stores nothing.
   */
  async stockMovements(
    auth: AuthContext,
    productId: string,
    page: { limit?: number; before?: string } = {},
  ): Promise<StockMovement[]> {
    const all = await this.allStockMovements(auth, productId);
    let end = all.length;
    if (page.before !== undefined) {
      end = all.findIndex((m) => m.eventId === page.before);
      if (end < 0) {
        throw new ApiException('validation_failed', undefined, [
          { field: 'before', rule: 'unknown_event', message: 'is not a movement of this product' },
        ]);
      }
    }
    // the newest `limit` before that point, still oldest first
    return all.slice(page.limit === undefined ? 0 : Math.max(0, end - page.limit), end);
  }

  private async allStockMovements(auth: AuthContext, productId: string): Promise<StockMovement[]> {
    const out = await this.db.withBusiness(auth.businessId, async (trx) => {
      await this.requireProduct(trx, productId);
      const { ordered, meta, state, approvals, late } = await this.replayProducts(
        trx,
        auth.businessId,
        [productId],
      );
      return ordered.map((e): StockMovement => {
        const m = meta.get(e.id);
        const mv = state.movements.get(e.id);
        const pl = e.payload as unknown as Record<string, unknown>;
        const row: StockMovement = {
          eventId: e.id,
          type: e.type,
          occurredAt: e.occurredAt,
          receivedAt: m?.received_at.toISOString() ?? e.occurredAt,
          seq: m?.seq ?? '0',
          userId: e.userId,
          deviceId: e.deviceId,
          deltaBase: quantityString(mv?.deltaBase ?? 0),
        };
        if (typeof pl.reason === 'string') row.reason = pl.reason;
        if (typeof pl.note === 'string') row.note = pl.note;
        if (e.type === 'stock_in') {
          row.batchId = e.payload.batchId;
          if (e.payload.expiryDate !== undefined) row.expiryDate = e.payload.expiryDate;
        }
        if (e.type === 'sale_void') row.reversesEventId = e.payload.saleEventId;
        if (e.type === 'sale') row.voided = state.voidedSales.has(e.id);
        if (e.type === 'count') {
          row.countSessionId = e.payload.countSessionId;
          row.expectedBase = quantityString(mv?.expectedBase ?? 0);
          row.countedBase = quantityString(e.payload.countedBase);
          row.reportedExpectedBase = quantityString(e.payload.expectedBase);
        }
        if (late.has(e.id)) row.outOfOrder = true;
        const allocs = state.allocations.get(e.id);
        if (allocs !== undefined) {
          row.allocations = allocs.map((a) => {
            const approval =
              a.viaExpiredApproval === true && a.batchId !== null
                ? approvals.get(a.batchId)
                : undefined;
            return {
              batchId: a.batchId,
              qtyBase: quantityString(a.qtyBase),
              // informational only (D-005): never used for a total
              ...(a.costPerBaseMinor !== undefined ? { costPerBaseMinor: a.costPerBaseMinor } : {}),
              // exact cost of this draw, minor units; absent when not known
              ...(a.costMinor !== null ? { costMinor: minorToNumber(a.costMinor) } : {}),
              ...(a.costedFromLaterDelivery === true ? { costedFromLaterDelivery: true } : {}),
              ...(approval !== undefined ? { expiredApproval: approval } : {}),
            };
          });
        }
        return row;
      });
    });
    // Owner and Manager (stock.adjust) get the full history. An Attendant gets an operational
    // view: no adjustments or counts (count variance is management-only, D-063), no other
    // people's ids, no notes, no flags, no approval details, and never any cost.
    if (can(auth.role, 'stock.adjust')) {
      return can(auth.role, 'cost.view')
        ? out
        : out.map((m) => ({
            ...m,
            ...(m.allocations !== undefined
              ? {
                  allocations: m.allocations.map((al) => {
                    const rest = { ...al };
                    delete rest.costPerBaseMinor;
                    delete rest.costMinor;
                    delete rest.costedFromLaterDelivery;
                    return rest;
                  }),
                }
              : {}),
          }));
    }
    const OPERATIONAL: readonly StockEventType[] = ['sale', 'sale_void', 'stock_in', 'spoilage'];
    return out
      .filter((m) => OPERATIONAL.includes(m.type))
      .map((m): StockMovement => {
        const row: StockMovement = {
          eventId: m.eventId,
          type: m.type,
          occurredAt: m.occurredAt,
          deltaBase: m.deltaBase,
        };
        if (m.reason !== undefined) row.reason = m.reason;
        if (m.batchId !== undefined) row.batchId = m.batchId;
        if (m.expiryDate !== undefined) row.expiryDate = m.expiryDate;
        if (m.reversesEventId !== undefined) row.reversesEventId = m.reversesEventId;
        if (m.voided !== undefined) row.voided = m.voided;
        if (m.allocations !== undefined)
          row.allocations = m.allocations.map(({ batchId, qtyBase }) => ({ batchId, qtyBase }));
        return row;
      });
  }

  /**
   * POST /stock/:productId/batches/:batchId/approve-expired (D-063). An Owner or Manager approves
   * the sale of an expired batch. The approval is a server-side row written under the same
   * per-business lock as ingestion, so a replay never sees it half-way; it changes no event and
   * not the expiry date. Repeating it returns the existing approval. Open `expired_stock` flags
   * that the approval covers clear on the spot, because replay no longer produces them.
   */
  async approveExpired(
    auth: AuthContext,
    productId: string,
    batchId: string,
    note: string | undefined,
  ): Promise<ExpiredStockApproval> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      await trx
        .updateTable('sync_state')
        .set({ last_seq: sql`last_seq` })
        .where('business_id', '=', auth.businessId)
        .execute();
      await this.requireProduct(trx, productId);
      const existing = (await this.loadApprovals(trx)).get(batchId);
      if (existing !== undefined) {
        if (existing.productId !== productId)
          throw new ApiException('not_found', 'Batch not found for this product.');
        return existing;
      }
      const snap = await this.snapshot(trx, auth.businessId);
      const batch = allBatches(snap.state).find(
        (b) => b.id === batchId && b.productId === productId,
      );
      if (batch === undefined)
        throw new ApiException(
          'not_found',
          'Batch not found for this product, or none of it is left.',
        );
      if (
        batch.expiryDate === undefined ||
        !isExpiredAt(batch, this.clock.now().toISOString(), snap.business.timezone)
      )
        throw new ApiException('conflict', 'This batch has not expired, so it needs no approval.');
      const row = await trx
        .insertInto('expired_stock_approval')
        .values({
          business_id: auth.businessId,
          product_id: productId,
          batch_id: batchId,
          expiry_date: batch.expiryDate,
          qty_remaining_base: quantityString(batch.qtyRemainingBase),
          note: note === undefined || note.trim() === '' ? null : note.trim(),
          approved_by_user_id: auth.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'stock.expired_allocation_approved',
        outcome: 'success',
        metadata: {
          approvalId: row.id,
          productId,
          batchId,
          expiryDate: batch.expiryDate,
          qtyRemainingBase: quantityString(batch.qtyRemainingBase),
        },
      });
      await this.reconcileStockConflicts(trx, await this.snapshot(trx, auth.businessId));
      const saved = (await this.loadApprovals(trx)).get(batchId);
      if (saved === undefined) throw new ApiException('internal_error');
      return saved;
    });
  }

  /**
   * GET /stock/counts/:sessionId/variance. The count events of one count session with the stock the
   * server expected at each count's replay position (D-057) and the variance; the quantity the
   * device reported as expected is kept next to it, never used.
   */
  async countVariance(auth: AuthContext, sessionId: string): Promise<CountVarianceLine[]> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const counts = await trx
        .selectFrom('stock_event')
        .select(['product_id'])
        .where('type', '=', 'count')
        .where(sql<string>`payload->>'countSessionId'`, '=', sessionId)
        .execute();
      if (counts.length === 0) throw new ApiException('not_found', 'Count session not found.');
      const productIds = [...new Set(counts.map((c) => c.product_id ?? ''))];
      const { ordered, meta, state, late } = await this.replayProducts(
        trx,
        auth.businessId,
        productIds,
      );
      const lines: CountVarianceLine[] = [];
      for (const e of ordered) {
        if (e.type !== 'count' || e.payload.countSessionId !== sessionId) continue;
        const mv = state.movements.get(e.id);
        lines.push({
          eventId: e.id,
          productId: e.productId,
          occurredAt: e.occurredAt,
          seq: meta.get(e.id)?.seq ?? '0',
          countedBase: quantityString(e.payload.countedBase),
          expectedBase: quantityString(mv?.expectedBase ?? 0),
          reportedExpectedBase: quantityString(e.payload.expectedBase),
          varianceBase: quantityString(mv?.deltaBase ?? 0),
          outOfOrder: late.has(e.id),
          // a loss only (D-005 decision 3): the exact known cost of what was found missing. A
          // count above expected is not given a value.
          ...(mv !== undefined && mv.deltaBase < 0
            ? (() => {
                const c = allocationCost(state.allocations.get(e.id));
                return {
                  lossValueMinor: minorToNumber(c.costMinor),
                  lossUnvaluedBase: quantityString(c.unknownBase),
                };
              })()
            : {}),
        });
      }
      return lines;
    });
  }

  // -------------------------------------------------------------------------------------------
  // POST /sync/events
  // -------------------------------------------------------------------------------------------

  async pushEvents(auth: AuthContext, rawEvents: unknown[]): Promise<PushEventsResponse> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      // row lock: serialises writers of this business and allocates the sequence numbers
      const state = await trx
        .updateTable('sync_state')
        .set({ last_seq: sql`last_seq` })
        .where('business_id', '=', auth.businessId)
        .returning('last_seq')
        .executeTakeFirst();
      let seq = BigInt(state?.last_seq ?? '0');

      const res: PushEventsResponse = { accepted: [], duplicates: [], rejected: [] };
      const parsed: ParsedStockEvent[] = [];
      for (const raw of rawEvents) {
        if (carriesCountReviewId(raw)) {
          // DEF-028: only the server writes countReviewId (on the events a confirmed review posts)
          res.rejected.push({
            id:
              (raw as { id?: unknown }).id === undefined
                ? ''
                : String((raw as { id?: unknown }).id),
            code: 'bad_payload',
            message: 'A count event cannot name a count review; confirm the review instead.',
          });
          continue;
        }
        const r = stockEventSchema.safeParse(raw);
        if (r.success && isServerReservedEventId(r.data.id)) {
          res.rejected.push({
            id: r.data.id,
            code: 'bad_payload',
            message:
              'This event id is reserved for events the server writes. Use a random (version 4) id.',
          });
          continue;
        }
        if (r.success) {
          parsed.push(r.data);
          continue;
        }
        const id =
          raw !== null && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string'
            ? raw.id
            : '';
        const first = r.error.issues[0];
        res.rejected.push({
          id,
          code: 'bad_payload',
          message: `Invalid event${first !== undefined ? ` (${first.path.join('.')}: ${first.message})` : ''}.`,
        });
      }
      if (parsed.length === 0) return res;

      const ids = parsed.map((e) => e.id);
      const existing = new Map(
        (
          await trx
            .selectFrom('stock_event')
            .select(['client_event_id', 'type', 'product_id', 'payload', 'occurred_at'])
            .where('client_event_id', 'in', ids)
            .execute()
        ).map((r) => [r.client_event_id, r]),
      );
      const productRows = await trx
        .selectFrom('product')
        .select(['id', 'name', 'archived_at'])
        .where('id', 'in', [...new Set(parsed.map((e) => e.productId))])
        .execute();
      const products = new Map(productRows.map((p) => [p.id, p]));
      // One server clock reading for the whole push. It is the stored receipt time, the backdating
      // flag's reference (D-064) and the reference of the attendant void window, so they all agree.
      const receivedAt = this.clock.now();
      const voidTargets = parsed.flatMap((e) =>
        e.type === 'sale_void' ? [e.payload.saleEventId] : [],
      );
      const storedSales = new Map<string, SaleRef>(
        (voidTargets.length === 0
          ? []
          : await trx
              .selectFrom('stock_event')
              .select(['id', 'user_id', 'occurred_at', 'received_at', 'device_id', 'product_id'])
              .where('type', '=', 'sale')
              .where('id', 'in', voidTargets)
              .execute()
        ).map((s): [string, SaleRef] => [
          s.id,
          {
            userId: s.user_id,
            occurredAt: s.occurred_at.toISOString(),
            receivedAt: s.received_at.toISOString(),
            deviceId: s.device_id,
            productId: s.product_id,
          },
        ]),
      );
      const voidDenials: { eventId: string; saleEventId: string; reason: VoidDenialReason }[] = [];
      /** accepted attendant voids that relied on the offline allowance: flagged for review below */
      const offlineVoids = new Set<string>();
      // A refused void is remembered: the same user cannot retry the same sale and claim, this
      // time, that the phone was offline. Only needed for roles bound by the window.
      const deniedBefore = new Set<string>();
      if (voidTargets.length > 0 && !can(auth.role, 'record.archive')) {
        const denied = await trx
          .selectFrom('audit_log')
          .select(sql<string>`metadata->>'saleEventId'`.as('sale_event_id'))
          .where('action', '=', 'sync.void_denied')
          .where('actor_user_id', '=', auth.userId)
          .where(sql<string>`metadata->>'saleEventId'`, 'in', voidTargets)
          .execute();
        for (const d of denied) deniedBefore.add(d.sale_event_id);
      }

      const refs = await this.loadRefs(trx, parsed);
      const fresh: ParsedStockEvent[] = [];
      const seen = new Map<string, ParsedStockEvent>();
      const clashes: ParsedStockEvent[] = [];
      for (const e of parsed) {
        const stored = existing.get(e.id);
        const earlier = seen.get(e.id);
        if (stored !== undefined || earlier !== undefined) {
          // the same id is a retry only if it is the same event; otherwise the original is kept as it
          // is and this one is refused, loudly (D-002: no event payload is ever modified)
          const same =
            stored !== undefined
              ? sameAsStored(stored, e)
              : earlier !== undefined && isDeepStrictEqual(canonical(earlier), canonical(e));
          if (same) res.duplicates.push(e.id);
          else {
            clashes.push(e);
            res.rejected.push({
              id: e.id,
              code: 'idempotency_conflict',
              message:
                'An event with this id was already recorded with different content. The original was kept; this one was not stored.',
            });
          }
          continue;
        }
        // D-005: a sale's total is its unit price (as charged, so discounts stay) times its quantity.
        // Checked only for new events: a stored sale sent again is still a duplicate, not a refusal.
        if (e.type === 'sale' && !saleTotalMatches(e.payload)) {
          res.rejected.push({
            id: e.id,
            code: 'bad_payload',
            message: 'The sale total does not match the unit price times the quantity.',
          });
          continue;
        }
        const problem = this.validateEvent(auth, e, products, storedSales, refs, {
          receivedAt,
          offlineVoids,
          deniedBefore,
        });
        if (problem !== null) {
          res.rejected.push({ id: e.id, code: problem.code, message: problem.message });
          if (problem.voidDenial !== undefined) {
            voidDenials.push({ eventId: e.id, ...problem.voidDenial });
          }
          continue;
        }
        seen.set(e.id, e);
        fresh.push(e);
        if (e.type === 'sale') {
          storedSales.set(e.id, {
            userId: auth.userId,
            occurredAt: e.occurredAt,
            receivedAt: receivedAt.toISOString(),
            deviceId: auth.deviceId,
            productId: e.productId,
          });
        }
        res.accepted.push(e.id);
      }
      for (const e of clashes) {
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: 'sync.idempotency_conflict',
          outcome: 'denied',
          metadata: { eventId: e.id, eventType: e.type, deviceId: auth.deviceId },
        });
      }
      // A refused attendant void is audited in this same transaction: if the audit cannot be
      // written the whole push fails (nothing is stored), so a refusal can never turn into an
      // acceptance. The transaction commits these rows even when no event was accepted.
      for (const d of voidDenials) {
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: 'sync.void_denied',
          outcome: 'denied',
          metadata: {
            eventId: d.eventId,
            saleEventId: d.saleEventId,
            deviceId: auth.deviceId,
            reason: d.reason,
          },
        });
      }
      if (fresh.length === 0) return res;

      const seqOf = new Map<string, bigint>();
      await trx
        .insertInto('stock_event')
        .values(
          fresh.map((e) => {
            seq += 1n;
            seqOf.set(e.id, seq);
            return {
              id: e.id,
              business_id: auth.businessId,
              client_event_id: e.id,
              device_id: auth.deviceId,
              user_id: auth.userId,
              type: e.type,
              product_id: e.productId,
              payload: JSON.stringify(e.payload),
              occurred_at: e.occurredAt,
              received_at: receivedAt,
              seq: seq.toString(),
              reverses_event_id: e.type === 'sale_void' ? e.payload.saleEventId : null,
            };
          }),
        )
        .execute();
      await trx
        .updateTable('sync_state')
        .set({ last_seq: seq.toString() })
        .where('business_id', '=', auth.businessId)
        .execute();

      for (const e of fresh) {
        const p = products.get(e.productId);
        if (p?.archived_at !== null && p?.archived_at !== undefined) {
          await this.addConflict(trx, auth.businessId, {
            kind: 'product_deleted',
            productId: e.productId,
            eventId: e.id,
            message: `${p.name} was deleted, but a ${e.type.replace('_', ' ')} was recorded for it on another phone.`,
          });
        }
      }
      await this.flagSuspectEvents(trx, auth.businessId, fresh, products, receivedAt);
      await this.flagLateEvents(trx, auth.businessId, fresh, seqOf, products);
      for (const e of fresh) {
        if (!offlineVoids.has(e.id)) continue;
        const name = products.get(e.productId)?.name ?? 'Item';
        await this.addConflict(trx, auth.businessId, {
          kind: 'clock_suspect',
          productId: e.productId,
          eventId: e.id,
          message:
            `An attendant undid a sale of ${name} from a phone that had been offline. It was accepted ` +
            `because the times it carries fit the offline rules, but the phone's clock cannot be ` +
            `checked. Please confirm the sale should have been undone.`,
        });
      }
      await this.reconcileStockConflicts(trx, await this.snapshot(trx, auth.businessId));
      return res;
    });
  }

  /**
   * D-002 as amended by D-057: an event that is dated before a count of the same product that the
   * server stored earlier (lower `seq`) is applied in its place in history, and flagged
   * `out_of_order`, because the count may already include it. A count itself is never flagged.
   */
  private async flagLateEvents(
    trx: Tx,
    businessId: string,
    events: ParsedStockEvent[],
    seqOf: Map<string, bigint>,
    products: Map<string, { name: string }>,
  ): Promise<void> {
    const candidates = events.filter((e) => e.type !== 'count');
    if (candidates.length === 0) return;
    const counts = await trx
      .selectFrom('stock_event')
      .select(['product_id', 'occurred_at', 'seq'])
      .where('type', '=', 'count')
      .where('product_id', 'in', [...new Set(candidates.map((e) => e.productId))])
      .execute();
    for (const e of candidates) {
      const mySeq = seqOf.get(e.id);
      if (mySeq === undefined) continue;
      const at = Date.parse(e.occurredAt);
      let latest: Date | undefined;
      for (const c of counts) {
        if (c.product_id !== e.productId || BigInt(c.seq) >= mySeq || c.occurred_at.getTime() <= at)
          continue;
        if (latest === undefined || c.occurred_at > latest) latest = c.occurred_at;
      }
      if (latest === undefined) continue;
      const name = products.get(e.productId)?.name ?? 'Item';
      await this.addConflict(trx, businessId, {
        kind: 'out_of_order',
        productId: e.productId,
        eventId: e.id,
        message:
          `A ${e.type.replace('_', ' ')} for ${name} is dated ${e.occurredAt}, before the count recorded at ` +
          `${latest.toISOString()}. It was applied, and the count may already include it; please check the stock.`,
      });
    }
  }

  /**
   * D-002: flags, never changes. An event time more than 24 h ahead of the server clock is kept as
   * sent and flagged `clock_suspect`; an event whose unit is not one of the product's units, or
   * whose base quantity is not quantity x factor, is kept and flagged `unit_mismatch`.
   */
  private async flagSuspectEvents(
    trx: Tx,
    businessId: string,
    events: ParsedStockEvent[],
    products: Map<string, { name: string }>,
    receivedAt: Date,
  ): Promise<void> {
    const horizon = receivedAt.getTime() + BACKDATE_TOLERANCE_MS;
    const earliest = receivedAt.getTime() - BACKDATE_TOLERANCE_MS;
    const withUnit = events.filter((e) => unitIdOf(e) !== undefined);
    const units =
      withUnit.length === 0
        ? []
        : await trx
            .selectFrom('unit')
            .select(['id', 'product_id', 'factor'])
            .where('product_id', 'in', [...new Set(withUnit.map((e) => e.productId))])
            .execute();
    for (const e of events) {
      const name = products.get(e.productId)?.name ?? 'Item';
      if (Date.parse(e.occurredAt) > horizon) {
        await this.addConflict(trx, businessId, {
          kind: 'clock_suspect',
          productId: e.productId,
          eventId: e.id,
          message: `A ${e.type.replace('_', ' ')} for ${name} is dated more than a day ahead. The phone's clock may be wrong.`,
        });
      } else if (Date.parse(e.occurredAt) < earliest) {
        // D-064: kept as sent, never rejected. A genuine long offline spell looks the same as a
        // wrong clock, so this is for review only; an expired batch is still never taken unapproved.
        await this.addConflict(trx, businessId, {
          kind: 'clock_suspect',
          productId: e.productId,
          eventId: e.id,
          message: `A ${e.type.replace('_', ' ')} for ${name} is dated more than a day before it reached the server. It was recorded as sent; the phone may have been offline for a long time, or its clock may be wrong.`,
        });
      }
      const unitId = unitIdOf(e);
      if (unitId === undefined) continue;
      const unit = units.find((u) => u.id === unitId && u.product_id === e.productId);
      const sent = quantities(e);
      let problem: string | null = null;
      if (unit === undefined) problem = "a unit that is not one of this product's units";
      else if (sent !== null && Math.abs(sent.base - sent.qty * Number(unit.factor)) > 0.0001)
        problem = "a base quantity that does not match the unit's conversion factor";
      if (problem !== null) {
        await this.addConflict(trx, businessId, {
          kind: 'unit_mismatch',
          productId: e.productId,
          eventId: e.id,
          message: `A ${e.type.replace('_', ' ')} for ${name} has ${problem}. It was recorded as sent; please check it.`,
        });
      }
    }
  }

  /** Suppliers, purchase orders and batch ids that the pushed events refer to (RLS-scoped). */
  private async loadRefs(trx: Tx, events: ParsedStockEvent[]): Promise<EventRefs> {
    const supplierIds = new Set<string>();
    const orderIds = new Set<string>();
    const batchIds = new Set<string>();
    for (const e of events) {
      if (e.type === 'stock_in') {
        if (e.payload.supplierId !== undefined) supplierIds.add(e.payload.supplierId);
        if (e.payload.purchaseOrderId !== undefined) orderIds.add(e.payload.purchaseOrderId);
        batchIds.add(e.payload.batchId);
      } else if (e.type === 'spoilage' && e.payload.batchId !== undefined) {
        batchIds.add(e.payload.batchId);
      }
    }
    const suppliers =
      supplierIds.size === 0
        ? []
        : await trx
            .selectFrom('supplier')
            .select('id')
            .where('id', 'in', [...supplierIds])
            .execute();
    const orders =
      orderIds.size === 0
        ? []
        : await trx
            .selectFrom('purchase_order')
            .select('id')
            .where('id', 'in', [...orderIds])
            .execute();
    const batches =
      batchIds.size === 0
        ? []
        : await trx
            .selectFrom('stock_event')
            .select([sql<string>`payload->>'batchId'`.as('batch_id'), 'product_id'])
            .where('type', '=', 'stock_in')
            .where(sql<string>`payload->>'batchId'`, 'in', [...batchIds])
            .execute();
    return {
      suppliers: new Set(suppliers.map((r) => r.id)),
      orders: new Set(orders.map((r) => r.id)),
      batches: new Map(batches.map((r) => [r.batch_id, r.product_id ?? ''])),
    };
  }

  private validateEvent(
    auth: AuthContext,
    e: ParsedStockEvent,
    products: Map<string, { id: string; name: string; archived_at: Date | string | null }>,
    sales: Map<string, SaleRef>,
    refs: EventRefs,
    clockCtx: VoidContext,
  ): EventProblem | null {
    if (!products.has(e.productId))
      return { code: 'unknown_product', message: 'Product does not exist on the server.' };
    if (!can(auth.role, EVENT_PERMISSION[e.type]))
      return { code: 'forbidden', message: forbiddenMessage(e.type) };
    if (
      e.type === 'count' &&
      e.payload.countedByUserId !== undefined &&
      e.payload.countedByUserId.toLowerCase() !== auth.userId
    )
      return {
        code: 'user_mismatch',
        message: 'A count can only name the signed-in person as its counter.',
      };
    if (e.type === 'stock_in') {
      // D-062: every reference must be one of this business's own rows (RLS makes the lookups
      // tenant-scoped, so another business's id looks like "does not exist")
      const { supplierId, purchaseOrderId, batchId } = e.payload;
      if (supplierId !== undefined && !refs.suppliers.has(supplierId))
        return { code: 'unknown_supplier', message: 'The supplier does not exist.' };
      if (purchaseOrderId !== undefined && !refs.orders.has(purchaseOrderId))
        return { code: 'unknown_purchase_order', message: 'The purchase order does not exist.' };
      if (refs.batches.has(batchId))
        return { code: 'duplicate_batch', message: 'This batch id is already used by a delivery.' };
      refs.batches.set(batchId, e.productId);
    }
    if (e.type === 'spoilage' && e.payload.batchId !== undefined) {
      if (refs.batches.get(e.payload.batchId) !== e.productId)
        return {
          code: 'unknown_batch',
          message: 'The batch does not exist for this product.',
        };
    }
    if (e.type === 'sale_void') {
      const sale = sales.get(e.payload.saleEventId);
      if (sale === undefined)
        return { code: 'unknown_sale', message: 'The sale to undo was not found.' };
      if (sale.productId !== e.productId)
        return { code: 'bad_payload', message: 'The sale belongs to another product.' };
      if (!can(auth.role, 'record.archive')) {
        const denial = this.checkAttendantVoid(auth, e, sale, clockCtx);
        if (denial !== null) return denial;
      }
    }
    return null;
  }

  /**
   * The attendant's own-sale void rule. The device's clock is the device owner's to set, so the
   * window is measured on the server's clock; device times can only tighten the rule.
   *
   *  1. It must be the attendant's own sale.
   *  2. Device times: the void may not be 10 minutes or more after the sale, as the device says
   *     (a void dated before the sale is still accepted: a slow clock is not an attack).
   *  3. Server times: if the void reaches the server within 10 minutes of the sale having reached
   *     it, it is accepted: no device time is trusted to extend anything.
   *  4. Otherwise the void is allowed only as an OFFLINE-QUEUED void: its device time is more than a
   *     minute older than its arrival (a phone that claims to be online cannot use this), it comes
   *     from the same device as the sale, and it arrives within 24 h of the sale on the server's
   *     clock, and this user has not already had a void of that sale refused (a refused attempt
   *     cannot be retried as "offline"). It is accepted and flagged for a Manager to review.
   * A refusal carries its reason so the caller can audit it.
   */
  private checkAttendantVoid(
    auth: AuthContext,
    e: Extract<ParsedStockEvent, { type: 'sale_void' }>,
    sale: SaleRef,
    clockCtx: VoidContext,
  ): EventProblem | null {
    const refuse = (reason: VoidDenialReason): EventProblem => ({
      code: 'forbidden',
      message: 'Attendants can only undo their own sale within 10 minutes.',
      voidDenial: { saleEventId: e.payload.saleEventId, reason },
    });
    if (sale.userId !== auth.userId) return refuse('not_own_sale');
    if (Date.parse(e.occurredAt) - Date.parse(sale.occurredAt) >= OWN_VOID_WINDOW_MS) {
      return refuse('device_window');
    }
    const now = clockCtx.receivedAt.getTime();
    const serverGap = now - Date.parse(sale.receivedAt);
    if (serverGap <= OWN_VOID_WINDOW_MS) return null;
    // beyond 10 minutes on the server's clock: only an offline-queued void on the same device
    const queued = now - Date.parse(e.occurredAt) > VOID_QUEUED_AFTER_MS;
    if (!queued) return refuse('server_window');
    if (clockCtx.deniedBefore.has(e.payload.saleEventId)) return refuse('retry_after_denial');
    if (sale.deviceId !== auth.deviceId) return refuse('other_device');
    if (serverGap > OFFLINE_VOID_MAX_SERVER_GAP_MS) return refuse('offline_cap');
    clockCtx.offlineVoids.add(e.id);
    return null;
  }

  private async addConflict(
    trx: Tx,
    businessId: string,
    c: { kind: Conflict['kind']; productId: string; eventId: string; message: string },
  ): Promise<void> {
    await trx
      .insertInto('sync_conflict')
      .values({
        business_id: businessId,
        kind: c.kind,
        product_id: c.productId,
        event_id: c.eventId,
        message: c.message.slice(0, 1000),
        detected_at: this.clock.now(),
      })
      .onConflict((oc) =>
        oc
          .columns(['business_id', 'event_id', 'kind'])
          .where('event_id', 'is not', null)
          .doNothing(),
      )
      .execute();
  }

  /** BE-13: oversells are flagged, never overwritten. Flags clear when a delivery or count fixes them. */
  private async reconcileStockConflicts(trx: Tx, snap: Snapshot): Promise<void> {
    const byId = new Map(snap.products.map((p) => [p.id, p]));
    for (const i of snap.state.issues) {
      const p = byId.get(i.productId);
      const unit = p === undefined ? undefined : baseUnit(p.units);
      const short = fromBase(i.shortByBase, unit ?? { factor: 1 });
      await this.addConflict(trx, snap.business.id, {
        kind: i.kind,
        productId: i.productId,
        eventId: i.eventId,
        message:
          i.kind === 'expired_stock'
            ? `A sale of ${p?.name ?? 'Item'} could only be covered by expired stock (${short} ${unit?.name ?? ''}) that no manager has approved for sale. ` +
              (i.backdated === true
                ? 'The sale is dated more than a day before it reached the server, so it was judged on the day the server received it. '
                : '') +
              'The sale was recorded as sent. Approve the expired batch, or record it as spoilage.'
            : `${p?.name ?? 'Item'} was sold when stock showed none left (short by ${short} ${unit?.name ?? ''}). ` +
              'Two phones may have sold the last stock, or a delivery was not recorded.',
      });
    }
    // a flag clears when replay no longer produces it (a delivery, a count, or an approval)
    for (const kind of ['negative_stock', 'expired_stock'] as const) {
      const live = snap.state.issues.filter((i) => i.kind === kind).map((i) => i.eventId);
      let stale = trx
        .updateTable('sync_conflict')
        .set({ status: 'resolved', resolution: 'adjusted', resolved_at: this.clock.now() })
        .where('kind', '=', kind)
        .where('status', '=', 'open');
      if (live.length > 0) stale = stale.where('event_id', 'not in', live);
      await stale.execute();
    }
  }

  // -------------------------------------------------------------------------------------------
  // POST /sync/conflicts/:id/resolve
  // -------------------------------------------------------------------------------------------

  /**
   * D-086. A count replaces everything dated before it, so one dated "now" cannot replace events a
   * fast phone dated later, and one dated after them would swallow the correct sales that follow.
   * When such events exist, the manager's figure is recorded as a relative `adjustment` instead:
   * it holds wherever the events after it are dated. It is placed after any count of the product,
   * which would otherwise replace it. Null when nothing is dated ahead (the normal case).
   */
  private async stockDatedAhead(
    trx: Tx,
    auth: AuthContext,
    productId: string,
    now: Date,
  ): Promise<{ onHandBase: number; after: Date } | null> {
    // the same per-business lock as ingestion: nothing is added between this replay and our event
    await trx
      .updateTable('sync_state')
      .set({ last_seq: sql`last_seq` })
      .where('business_id', '=', auth.businessId)
      .execute();
    const { ordered, state } = await this.replayProducts(trx, auth.businessId, [productId]);
    if (!ordered.some((e) => e.occurredAt >= now.toISOString())) return null;
    let after = now.getTime();
    for (const e of ordered) {
      if (e.type === 'count') after = Math.max(after, Date.parse(e.occurredAt) + 1);
    }
    return { onHandBase: onHand(state.products.get(productId)), after: new Date(after) };
  }

  async resolveConflict(auth: AuthContext, id: string, r: ConflictResolution): Promise<Conflict> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const c = await trx
        .selectFrom('sync_conflict')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (c === undefined) throw new ApiException('not_found', 'Conflict not found.');
      if (c.status === 'resolved') {
        // resolving again with the same decision changes nothing; a different one is refused
        const same =
          (r.action === 'accept' && c.resolution === 'accepted') ||
          (r.action === 'adjust' && c.resolution === 'adjusted') ||
          (r.action === 'void' && c.resolution === 'voided');
        if (same) return toConflict(c);
        throw new ApiException('conflict', 'This flag has already been resolved.');
      }
      const now = this.clock.now();

      let extra: {
        type: 'count' | 'adjustment' | 'sale_void';
        payload: Record<string, unknown>;
        reverses: string | null;
        occurredAt?: Date;
      } | null = null;
      // D-086: a phone's clock ran ahead, so part of the log is dated after "now"
      const ahead =
        r.action === 'adjust' ? await this.stockDatedAhead(trx, auth, c.product_id, now) : null;
      if (r.action === 'adjust' && ahead !== null) {
        const delta = round6(r.qtyBase - ahead.onHandBase);
        if (delta !== 0) {
          extra = {
            type: 'adjustment',
            payload: { qtyBaseDelta: delta, reason: 'correction' },
            reverses: null,
            occurredAt: ahead.after,
          };
        }
      } else if (r.action === 'adjust') {
        const unit = await trx
          .selectFrom('unit')
          .select('id')
          .where('product_id', '=', c.product_id)
          .where('is_base', '=', true)
          .where('active', '=', true)
          .executeTakeFirst();
        extra = {
          type: 'count',
          payload: {
            countSessionId: `conflict:${c.id}`,
            expectedBase: 0,
            countedBase: r.qtyBase,
            unitId: unit?.id ?? c.product_id,
            countedQty: r.qtyBase,
          },
          reverses: null,
        };
      } else if (r.action === 'void' && c.event_id !== null) {
        const sale = await trx
          .selectFrom('stock_event')
          .select('id')
          .where('id', '=', c.event_id)
          .where('type', '=', 'sale')
          .executeTakeFirst();
        if (sale === undefined)
          throw new ApiException('constraint_violation', 'Only a sale can be undone.');
        extra = { type: 'sale_void', payload: { saleEventId: sale.id }, reverses: sale.id };
      }

      if (extra !== null) {
        const st = await trx
          .updateTable('sync_state')
          .set({ last_seq: sql`last_seq + 1` })
          .where('business_id', '=', auth.businessId)
          .returning('last_seq')
          .executeTakeFirstOrThrow();
        const eventId = randomUUID();
        await trx
          .insertInto('stock_event')
          .values({
            id: eventId,
            business_id: auth.businessId,
            client_event_id: eventId,
            device_id: auth.deviceId,
            user_id: auth.userId,
            type: extra.type,
            product_id: c.product_id,
            payload: JSON.stringify(extra.payload),
            occurred_at: extra.occurredAt ?? now,
            seq: st.last_seq,
            reverses_event_id: extra.reverses,
          })
          .execute();
      }

      const resolution =
        r.action === 'accept' ? 'accepted' : r.action === 'adjust' ? 'adjusted' : 'voided';
      await trx
        .updateTable('sync_conflict')
        .set({ status: 'resolved', resolution, resolved_at: now, resolved_by_user_id: auth.userId })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'sync.conflict_resolved',
        outcome: 'success',
        metadata: { conflictId: c.id, kind: c.kind, resolution, eventId: c.event_id },
      });
      await this.reconcileStockConflicts(trx, await this.snapshot(trx, auth.businessId));
      const out = await trx
        .selectFrom('sync_conflict')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return toConflict(out);
    });
  }

  // -------------------------------------------------------------------------------------------
  // stock count review (DEF-028, D-067): /stock/counts
  // -------------------------------------------------------------------------------------------

  /**
   * POST /stock/counts. The counter is the signed-in person; a request naming anyone else (or another
   * business) is refused and audited. Idempotent by review id: the same count again returns the stored
   * review; the same id with different content is refused (409) and the original kept. Stock is not
   * changed.
   */
  async submitCountReview(auth: AuthContext, input: CountReviewRequestInput): Promise<CountReview> {
    if (
      input.countedByUserId !== undefined &&
      input.countedByUserId.toLowerCase() !== auth.userId
    ) {
      await this.denyCountReview(auth, input.id, 'user_mismatch');
      throw new ApiException(
        'user_mismatch',
        'A count can only be sent for review by the person who made it, while they are signed in.',
      );
    }
    if (input.businessId !== undefined && input.businessId.toLowerCase() !== auth.businessId) {
      await this.denyCountReview(auth, input.id, 'wrong_business');
      throw new ApiException('wrong_business', 'This count belongs to a different business.');
    }
    const outcome = await this.db.withBusiness(auth.businessId, async (trx) => {
      const [stored] = await this.loadReviews(trx, { id: input.id });
      if (stored !== undefined) {
        if (sameReview(stored, input, auth.userId))
          return { review: (await this.withStaleness(trx, [stored]))[0] };
        return { clash: true as const };
      }
      const units = await trx
        .selectFrom('unit')
        .select(['id', 'product_id', 'factor'])
        .where(
          'id',
          'in',
          input.lines.map((l) => l.unitId.toLowerCase()),
        )
        .execute();
      for (const [i, l] of input.lines.entries()) {
        const unit = units.find((u) => u.id === l.unitId.toLowerCase());
        if (unit === undefined || unit.product_id !== l.productId.toLowerCase())
          throw new ApiException('invalid_reference', undefined, [
            {
              field: `lines.${i}.unitId`,
              rule: 'exists',
              message: 'must be a unit of this product in this business',
            },
          ]);
        if (Math.abs(Number(l.countedBase) - Number(l.countedQty) * Number(unit.factor)) > 1e-6)
          throw new ApiException('constraint_violation', undefined, [
            {
              field: `lines.${i}.countedBase`,
              rule: 'matchesFactor',
              message: "must equal countedQty times the unit's conversion factor",
            },
          ]);
      }
      // a retry racing the first send waits here for it, then finds the stored review below
      const inserted = await trx
        .insertInto('count_review')
        .values({
          id: input.id.toLowerCase(),
          business_id: auth.businessId,
          counted_by_user_id: auth.userId,
          device_id: auth.deviceId,
          scope: input.scope,
          label:
            input.label === undefined || input.label === null || input.label.trim() === ''
              ? null
              : input.label,
          started_at: input.startedAt,
          submitted_at: input.submittedAt,
        })
        .onConflict((oc) => oc.columns(['business_id', 'id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) {
        const [raced] = await this.loadReviews(trx, { id: input.id });
        if (raced !== undefined && sameReview(raced, input, auth.userId))
          return { review: (await this.withStaleness(trx, [raced]))[0] };
        return { clash: true as const };
      }
      await trx
        .insertInto('count_review_line')
        .values(
          input.lines.map((l) => ({
            business_id: auth.businessId,
            count_review_id: input.id.toLowerCase(),
            product_id: l.productId.toLowerCase(),
            unit_id: l.unitId.toLowerCase(),
            counted_qty: l.countedQty,
            counted_base: l.countedBase,
            expected_base: l.expectedBase,
            counted_at: l.countedAt,
          })),
        )
        .execute();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'count.review_submitted',
        outcome: 'success',
        metadata: {
          reviewId: input.id.toLowerCase(),
          lines: input.lines.length,
          deviceId: auth.deviceId,
        },
      });
      const [created] = await this.loadReviews(trx, { id: input.id });
      return { review: (await this.withStaleness(trx, created === undefined ? [] : [created]))[0] };
    });
    if ('clash' in outcome) {
      await this.audit.recordStandalone({
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'count.review_idempotency_conflict',
        outcome: 'denied',
        metadata: { reviewId: input.id.toLowerCase(), deviceId: auth.deviceId },
      });
      throw new ApiException(
        'idempotency_conflict',
        'A count with this id was already sent with different content. The original was kept.',
      );
    }
    if (outcome.review === undefined) throw new ApiException('internal_error');
    return outcome.review;
  }

  private async denyCountReview(
    auth: AuthContext,
    reviewId: string,
    reason: string,
  ): Promise<void> {
    await this.audit.recordStandalone({
      businessId: auth.businessId,
      actorUserId: auth.userId,
      action: 'count.review_identity_denied',
      outcome: 'denied',
      metadata: { reviewId: reviewId.toLowerCase(), reason, deviceId: auth.deviceId },
    });
  }

  /** GET /stock/counts. With count.submit: the business's reviews; otherwise the caller's own only. */
  async listCountReviews(auth: AuthContext, status?: CountReviewStatus): Promise<CountReview[]> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const reviews = await this.loadReviews(trx, {
        status,
        countedBy: can(auth.role, 'count.submit') ? undefined : auth.userId,
      });
      return this.withStaleness(trx, reviews);
    });
  }

  /**
   * GET /stock/counts/:id. Visible to its counter and to Owners and Managers of the business only
   * (decision 12); anyone else, and other businesses (RLS), get 404, never 403.
   */
  async getCountReview(auth: AuthContext, id: string): Promise<CountReview> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const [r] = await this.loadReviews(trx, { id });
      if (r === undefined || (!can(auth.role, 'count.submit') && r.countedBy.id !== auth.userId))
        throw new ApiException('not_found', 'Count not found.');
      const [shown] = await this.withStaleness(trx, [r]);
      if (shown === undefined) throw new ApiException('not_found', 'Count not found.');
      return shown;
    });
  }

  /**
   * POST /stock/counts/:id/confirm (count.submit). Posts one `count` event per line: author = the
   * confirmer, countedByUserId = the counter, occurredAt = when the line was counted, with
   * deterministic ids. Confirming again returns the review unchanged; a returned review is 409; a
   * stale review needs `acknowledgeChangesSinceCount: true` (else 409 stale_count_unacknowledged).
   */
  async confirmCountReview(
    auth: AuthContext,
    id: string,
    req: { acknowledgeChangesSinceCount?: boolean },
  ): Promise<CountReview> {
    if (!can(auth.role, 'count.submit')) throw new ApiException('forbidden');
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const locked = await trx
        .selectFrom('count_review')
        .select(['id', 'status'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) throw new ApiException('not_found', 'Count not found.');
      const [review] = await this.loadReviews(trx, { id });
      if (review === undefined) throw new ApiException('not_found', 'Count not found.');
      if (locked.status === 'confirmed') return this.presentOne(trx, review);
      if (locked.status === 'returned')
        throw new ApiException('conflict', 'This count was sent back, so it cannot be confirmed.');

      const shown = await this.presentOne(trx, review);
      const acknowledged = req.acknowledgeChangesSinceCount === true;
      if (shown.stale === true && !acknowledged)
        throw new ApiException('stale_count_unacknowledged');

      const state = await trx
        .updateTable('sync_state')
        .set({ last_seq: sql`last_seq` })
        .where('business_id', '=', auth.businessId)
        .returning('last_seq')
        .executeTakeFirst();
      let seq = BigInt(state?.last_seq ?? '0');
      const eventIds = review.lines.map((l) =>
        confirmationEventId(auth.businessId, review.id, l.productId),
      );
      await trx
        .insertInto('stock_event')
        .values(
          review.lines.map((l, i) => {
            seq += 1n;
            const eventId = eventIds[i] ?? '';
            return {
              id: eventId,
              business_id: auth.businessId,
              client_event_id: eventId,
              device_id: auth.deviceId,
              user_id: auth.userId,
              type: 'count' as const,
              product_id: l.productId,
              payload: JSON.stringify({
                countSessionId: review.id,
                countReviewId: review.id,
                countedByUserId: review.countedBy.id,
                expectedBase: Number(l.expectedBase),
                countedBase: Number(l.countedBase),
                unitId: l.unitId,
                countedQty: Number(l.countedQty),
              }),
              occurred_at: l.countedAt,
              seq: seq.toString(),
              reverses_event_id: null,
            };
          }),
        )
        .execute();
      await trx
        .updateTable('sync_state')
        .set({ last_seq: seq.toString() })
        .where('business_id', '=', auth.businessId)
        .execute();
      await trx
        .updateTable('count_review')
        .set({
          status: 'confirmed',
          confirmed_by_user_id: auth.userId,
          confirmed_at: this.clock.now(),
          event_ids: eventIds,
        })
        .where('id', '=', id)
        .execute();

      const archived = await trx
        .selectFrom('product')
        .select(['id', 'name'])
        .where(
          'id',
          'in',
          review.lines.map((l) => l.productId),
        )
        .where('archived_at', 'is not', null)
        .execute();
      for (const p of archived) {
        await this.addConflict(trx, auth.businessId, {
          kind: 'product_deleted',
          productId: p.id,
          eventId: eventIds[review.lines.findIndex((l) => l.productId === p.id)] ?? '',
          message: `${p.name} was deleted, but a count of it was confirmed.`,
        });
      }
      await this.reconcileStockConflicts(trx, await this.snapshot(trx, auth.businessId));
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'count.review_confirmed',
        outcome: 'success',
        targetUserId: review.countedBy.id,
        metadata: {
          reviewId: review.id,
          events: eventIds.length,
          stale: shown.stale === true,
          staleReasons: (shown.staleReasons ?? []).join(','),
          acknowledged,
        },
      });
      const [after] = await this.loadReviews(trx, { id });
      if (after === undefined) throw new ApiException('internal_error');
      return this.presentOne(trx, after);
    });
  }

  /** POST /stock/counts/:id/return (count.submit). A reason is required; stock is not changed. */
  async returnCountReview(auth: AuthContext, id: string, reason: string): Promise<CountReview> {
    if (!can(auth.role, 'count.submit')) throw new ApiException('forbidden');
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const locked = await trx
        .selectFrom('count_review')
        .select(['id', 'status'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) throw new ApiException('not_found', 'Count not found.');
      if (locked.status === 'confirmed')
        throw new ApiException('conflict', 'This count was already confirmed.');
      if (locked.status === 'awaiting_confirmation') {
        await trx
          .updateTable('count_review')
          .set({
            status: 'returned',
            returned_by_user_id: auth.userId,
            returned_at: this.clock.now(),
            return_reason: reason,
          })
          .where('id', '=', id)
          .execute();
        const [r] = await this.loadReviews(trx, { id });
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: 'count.review_returned',
          outcome: 'success',
          targetUserId: r?.countedBy.id ?? null,
          metadata: { reviewId: id.toLowerCase() },
        });
      }
      const [after] = await this.loadReviews(trx, { id });
      if (after === undefined) throw new ApiException('internal_error');
      return this.presentOne(trx, after);
    });
  }

  /** Reviews with their lines and the names of the people involved (RLS: this business only). */
  private async loadReviews(
    trx: Tx,
    where: { id?: string; status?: CountReviewStatus; countedBy?: string },
  ): Promise<CountReview[]> {
    let q = trx.selectFrom('count_review').selectAll();
    if (where.id !== undefined) q = q.where('id', '=', where.id.toLowerCase());
    if (where.status !== undefined) q = q.where('status', '=', where.status);
    if (where.countedBy !== undefined) q = q.where('counted_by_user_id', '=', where.countedBy);
    const rows = await q.orderBy('submitted_at', 'desc').orderBy('id').execute();
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const lines = await trx
      .selectFrom('count_review_line')
      .selectAll()
      .where('count_review_id', 'in', ids)
      .orderBy('product_id')
      .execute();
    const people = new Set<string>();
    for (const r of rows) {
      people.add(r.counted_by_user_id);
      if (r.confirmed_by_user_id !== null) people.add(r.confirmed_by_user_id);
      if (r.returned_by_user_id !== null) people.add(r.returned_by_user_id);
    }
    const names = new Map(
      (
        await trx
          .selectFrom('app_user')
          .select(['id', 'display_name'])
          .where('id', 'in', [...people])
          .execute()
      ).map((u) => [u.id, u.display_name]),
    );
    const person = (uid: string) => ({ id: uid, name: names.get(uid) ?? '' });
    return rows.map((r): CountReview => {
      const out: CountReview = {
        id: r.id,
        businessId: r.business_id,
        status: r.status,
        countedBy: person(r.counted_by_user_id),
        deviceId: r.device_id,
        scope: r.scope,
        startedAt: r.started_at.toISOString(),
        submittedAt: r.submitted_at.toISOString(),
        lines: lines
          .filter((l) => l.count_review_id === r.id)
          .map((l): CountReviewLine => ({
            productId: l.product_id,
            unitId: l.unit_id,
            countedQty: trimDecimal(l.counted_qty),
            countedBase: trimDecimal(l.counted_base),
            expectedBase: trimDecimal(l.expected_base),
            countedAt: l.counted_at.toISOString(),
          })),
        staleThresholdHours: COUNT_REVIEW_STALE_AFTER_HOURS,
      };
      if (r.label !== null) out.label = r.label;
      if (r.confirmed_by_user_id !== null) out.confirmedBy = person(r.confirmed_by_user_id);
      if (r.confirmed_at !== null) out.confirmedAt = r.confirmed_at.toISOString();
      if (r.event_ids !== null) out.eventIds = r.event_ids;
      if (r.returned_by_user_id !== null) out.returnedBy = person(r.returned_by_user_id);
      if (r.returned_at !== null) out.returnedAt = r.returned_at.toISOString();
      if (r.return_reason !== null) out.returnReason = r.return_reason;
      return out;
    });
  }

  private async presentOne(trx: Tx, review: CountReview): Promise<CountReview> {
    const [shown] = await this.withStaleness(trx, [review]);
    return shown ?? review;
  }

  /**
   * Decisions 11 and 13, computed now: for each review awaiting confirmation, the changes to each
   * counted product after it was counted, and whether the review is stale (and why).
   */
  private async withStaleness(trx: Tx, reviews: CountReview[]): Promise<CountReview[]> {
    const awaiting = reviews.filter((r) => r.status === 'awaiting_confirmation');
    if (awaiting.length === 0) return reviews;
    const productIds = [...new Set(awaiting.flatMap((r) => r.lines.map((l) => l.productId)))];
    const businessId = awaiting[0]?.businessId ?? '';
    const { ordered, state } = await this.replayProducts(trx, businessId, productIds);
    const deltas = new Map<string, number>();
    for (const [eventId, mv] of state.movements) deltas.set(eventId, mv.deltaBase);
    const now = this.clock.now();
    return reviews.map((r) => {
      if (r.status !== 'awaiting_confirmation') return r;
      const lines = r.lines.map((l) => ({
        ...l,
        changesSinceCount: changesSince(ordered, deltas, l.productId, l.countedAt),
      }));
      const reasons = staleReasons(
        lines.map((l) => l.countedAt),
        lines.map((l) => l.changesSinceCount.movementCount),
        now,
      );
      return { ...r, lines, stale: reasons.length > 0, staleReasons: reasons };
    });
  }

  // -------------------------------------------------------------------------------------------
  // mutations (Idempotency-Key)
  // -------------------------------------------------------------------------------------------

  /**
   * Runs a change once per Idempotency-Key. The receipt is claimed first in the same transaction, so
   * a concurrent retry waits and then does nothing; a key reused for something else is a 409. When
   * `fn` returns an audit note, it is written in the same transaction (so a record exists exactly
   * when the change does, and a repeat of the same key records nothing).
   */
  async mutate(
    auth: AuthContext,
    key: string | undefined,
    kind: string,
    content: unknown,
    fn: (trx: Tx) => Promise<AuditNote | null>,
  ): Promise<void> {
    await this.db.withBusiness(auth.businessId, async (trx) => {
      if (key !== undefined && key !== '') {
        if (key.length > 100) throw new ApiException('bad_request', 'Idempotency-Key is too long.');
        const first = await claimIdempotencyKey(trx, {
          businessId: auth.businessId,
          userId: auth.userId,
          key,
          kind,
          content,
        });
        if (!first) return; // already applied
      }
      const note = await fn(trx);
      if (note) {
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: note.action,
          outcome: 'success',
          metadata: note.metadata,
        });
      }
    });
  }

  private async categoryId(
    trx: Tx,
    businessId: string,
    name: string | undefined,
  ): Promise<string | null> {
    const n = name?.trim() ?? '';
    if (n === '') return null;
    const found = await trx
      .selectFrom('category')
      .select('id')
      .where(sql<boolean>`lower(name) = lower(${n})`)
      .executeTakeFirst();
    if (found !== undefined) return found.id;
    const created = await trx
      .insertInto('category')
      .values({ business_id: businessId, name: n })
      .returning('id')
      .executeTakeFirstOrThrow();
    return created.id;
  }

  private async replaceUnits(
    trx: Tx,
    businessId: string,
    productId: string,
    units: UnitInput[],
  ): Promise<void> {
    await this.refuseChangedFactorOfUsedUnits(trx, productId, units);
    await trx
      .updateTable('unit')
      .set({ active: false })
      .where('product_id', '=', productId)
      .where('active', '=', true)
      .execute();
    for (const u of units) {
      const values = {
        label: u.name,
        factor: u.factor,
        is_base: u.isBase,
        default_price_minor: u.sellPriceMinor ?? null,
        is_default_sale: u.isDefaultSale,
        allow_fraction: u.allowFraction,
        active: true,
      };
      const updated = await trx
        .updateTable('unit')
        .set(values)
        .where('id', '=', u.id)
        .where('product_id', '=', productId)
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        await trx
          .insertInto('unit')
          .values({ ...values, id: u.id, business_id: businessId, product_id: productId })
          .execute();
      }
    }
  }

  /**
   * D-054: a unit that stock events refer to keeps its conversion factor and base flag. Changing
   * either needs a new unit (new id); the old one can be left out of the list, which deactivates
   * it without touching its factor. The database has a trigger as a backstop.
   */
  private async refuseChangedFactorOfUsedUnits(
    trx: Tx,
    productId: string,
    units: UnitInput[],
  ): Promise<void> {
    const existing = await trx
      .selectFrom('unit')
      .select(['id', 'factor', 'is_base'])
      .where('product_id', '=', productId)
      .execute();
    const micro = (v: string | number): number => Math.round(Number(v) * 1e6);
    for (const u of units) {
      const old = existing.find((e) => e.id === u.id.toLowerCase());
      if (old === undefined) continue;
      if (micro(old.factor) === micro(u.factor) && old.is_base === u.isBase) continue;
      const used = await trx
        .selectFrom('stock_event')
        .select('id')
        .where(sql<boolean>`(payload ->> 'unitId') = ${old.id}`)
        .limit(1)
        .executeTakeFirst();
      if (used !== undefined)
        throw new ApiException(
          'conflict',
          'This unit is used by recorded stock, so its conversion factor cannot change. Add a new unit with the new factor instead.',
          [
            {
              field: `units.${u.id}`,
              rule: 'unit_in_use',
              message: 'conversion factor and base flag are fixed once stock events use the unit',
            },
          ],
        );
    }
  }

  private async requireProduct(trx: Tx, productId: string): Promise<void> {
    const p = await trx
      .selectFrom('product')
      .select('id')
      .where('id', '=', productId)
      .executeTakeFirst();
    if (p === undefined) throw new ApiException('not_found', 'Product not found.');
  }

  async createProduct(
    auth: AuthContext,
    key: string | undefined,
    input: ProductCreateInput & { id: string },
  ): Promise<void> {
    await this.mutate(auth, key, 'product.create', input, async (trx) => {
      await lockProductNames(trx, auth.businessId);
      const existing = await trx
        .selectFrom('product')
        .select('id')
        .where('id', '=', input.id)
        .executeTakeFirst();
      if (existing === undefined) {
        const holder = await productNameHolder(trx, input.name);
        if (holder !== undefined) throw duplicateNameError(holder);
        await this.refuseTakenCode(trx, input);
      }
      const created = await this.insertProduct(trx, auth.businessId, input);
      return created ? { action: 'product.created', metadata: { productId: input.id } } : null;
    });
  }

  /**
   * 409 naming the code that is already used (D-090). Archived products keep their codes, and
   * row-level security keeps the look-up to this business. The unique indexes stay the final guard.
   */
  private async refuseTakenCode(
    trx: Tx,
    input: { sku?: string | null | undefined; barcode?: string | null | undefined },
  ): Promise<void> {
    for (const field of ['sku', 'barcode'] as const) {
      const value = input[field];
      if (!value) continue;
      const holder = await trx
        .selectFrom('product')
        .select('id')
        .where(field, '=', value)
        .limit(1)
        .executeTakeFirst();
      if (holder === undefined) continue;
      const message =
        field === 'sku'
          ? 'A product with this code already exists.'
          : 'A product with this barcode already exists.';
      throw new ApiException('conflict', message, [{ field, rule: `duplicate_${field}`, message }]);
    }
  }

  /**
   * Creates several products in ONE transaction (D-077, the PWA's `products.createMany`).
   *
   * - A product whose id this business already has counts as created, so a retry changes nothing.
   *   This is why no mutation receipt is kept: the answer is worked out again from what is stored.
   * - A product whose name, SKU or barcode is already taken is left out and reported in `rejected`.
   * - Anything else that fails rolls the whole request back.
   */
  async createProducts(auth: AuthContext, input: ProductBulkInput): Promise<BulkCreateResult> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      await lockProductNames(trx, auth.businessId);
      const result: BulkCreateResult = { created: [], rejected: [] };
      for (const product of input.products) {
        const clash = await this.productClash(trx, product);
        if (clash !== undefined) {
          result.rejected.push({ id: product.id, ...clash });
          continue;
        }
        if (await this.insertProduct(trx, auth.businessId, product)) {
          await this.audit.record(trx, {
            businessId: auth.businessId,
            actorUserId: auth.userId,
            action: 'product.created',
            outcome: 'success',
            metadata: { productId: product.id },
          });
        }
        result.created.push(product.id);
      }
      return result;
    });
  }

  /** Why a NEW product cannot be added; undefined when it can, or when this id already exists. */
  private async productClash(
    trx: Tx,
    product: ProductBulkInput['products'][number],
  ): Promise<{ code: BulkRejectCode; message: string; existingProductId?: string } | undefined> {
    const taken = async (condition: RawBuilder<boolean>): Promise<boolean> =>
      (await trx
        .selectFrom('product')
        .select('id')
        .where(condition)
        .limit(1)
        .executeTakeFirst()) !== undefined;
    if (await taken(sql<boolean>`id = ${product.id}`)) return undefined;
    const holder = await productNameHolder(trx, product.name);
    if (holder !== undefined)
      return {
        code: 'duplicate_name',
        message: duplicateNameMessage(product.name),
        existingProductId: holder,
      };
    // SKU and barcode are unique including archived products
    if (product.sku && (await taken(sql<boolean>`sku = ${product.sku}`)))
      return { code: 'duplicate_sku', message: `The code of "${product.name}" is already used.` };
    if (product.barcode && (await taken(sql<boolean>`barcode = ${product.barcode}`)))
      return {
        code: 'duplicate_barcode',
        message: `The barcode of "${product.name}" is already used.`,
      };
    return undefined;
  }

  /**
   * Inserts a product and its units inside the caller's transaction. The same id twice is the same
   * product: nothing happens and false is returned. Also used by the bulk add from the catalogue.
   */
  async insertProduct(
    trx: Tx,
    businessId: string,
    input: Omit<ProductCreateInput, 'reorderLevelBase'> & {
      id: string;
      /** a decimal string is stored exactly; a number is what the PWA contract sends */
      reorderLevelBase: number | string;
    },
  ): Promise<boolean> {
    const exists = await trx
      .selectFrom('product')
      .select('id')
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (exists !== undefined) return false;
    const blank = (v: string | null | undefined): string | null =>
      v === undefined || v === null || v === '' ? null : v;
    await trx
      .insertInto('product')
      .values({
        id: input.id,
        business_id: businessId,
        category_id: await this.categoryId(trx, businessId, input.category),
        name: input.name,
        sku: blank(input.sku),
        barcode: blank(input.barcode),
        reorder_level: input.reorderLevelBase,
        is_favourite: input.isFavourite,
        photo_url: input.photoUrl ?? null,
      })
      .execute();
    await this.replaceUnits(trx, businessId, input.id, input.units);
    return true;
  }

  async updateProduct(
    auth: AuthContext,
    key: string | undefined,
    productId: string,
    patch: ProductPatchInput,
  ): Promise<void> {
    await this.mutate(auth, key, 'product.update', { productId, patch }, async (trx) => {
      await this.requireProduct(trx, productId);
      const set: Record<string, unknown> = {};
      if (patch.name !== undefined) {
        await lockProductNames(trx, auth.businessId);
        const current = await trx
          .selectFrom('product')
          .select(['name', 'archived_at'])
          .where('id', '=', productId)
          .executeTakeFirstOrThrow();
        // a new name must be free; keeping the name (or only its letter case) is always allowed
        if (
          current.archived_at === null &&
          patch.name.toLowerCase() !== current.name.toLowerCase()
        ) {
          const holder = await productNameHolder(trx, patch.name, productId);
          if (holder !== undefined) throw duplicateNameError(holder);
        }
        set.name = patch.name;
      }
      if (patch.category !== undefined)
        set.category_id = await this.categoryId(trx, auth.businessId, patch.category);
      if (patch.sku !== undefined)
        set.sku = patch.sku === null || patch.sku === '' ? null : patch.sku;
      if (patch.barcode !== undefined)
        set.barcode = patch.barcode === null || patch.barcode === '' ? null : patch.barcode;
      if (patch.reorderLevelBase !== undefined) set.reorder_level = patch.reorderLevelBase;
      if (patch.isFavourite !== undefined) set.is_favourite = patch.isFavourite;
      if (patch.photoUrl !== undefined)
        set.photo_url = patch.photoUrl === '' ? null : patch.photoUrl;
      if (Object.keys(set).length === 0) return null;
      await trx.updateTable('product').set(set).where('id', '=', productId).execute();
      // field names only (never values): which parts of the product were changed
      const fields = Object.keys(patch).sort().join(',');
      return { action: 'product.updated', metadata: { productId, fields } };
    });
  }

  async deleteProduct(
    auth: AuthContext,
    key: string | undefined,
    productId: string,
  ): Promise<void> {
    await this.mutate(auth, key, 'product.delete', { productId }, async (trx) => {
      await this.requireProduct(trx, productId);
      await trx
        .updateTable('product')
        .set({ archived_at: sql`coalesce(archived_at, now())` })
        .where('id', '=', productId)
        .execute();
      return { action: 'product.deleted', metadata: { productId } };
    });
  }

  async replaceProductUnits(
    auth: AuthContext,
    key: string | undefined,
    productId: string,
    units: UnitInput[],
  ): Promise<void> {
    await this.mutate(auth, key, 'units.replace', { productId, units }, async (trx) => {
      await this.requireProduct(trx, productId);
      await this.replaceUnits(trx, auth.businessId, productId, units);
      // touch the product so its updatedAt reflects the change
      await trx
        .updateTable('product')
        .set({ updated_at: this.clock.now() })
        .where('id', '=', productId)
        .execute();
      return {
        action: 'product.units_replaced',
        metadata: { productId, unitCount: units.length },
      };
    });
  }

  async upsertSupplier(
    auth: AuthContext,
    key: string | undefined,
    s: SupplierInput,
  ): Promise<void> {
    await this.mutate(auth, key, 'supplier.upsert', { s }, async (trx) => {
      const values = {
        name: s.name,
        phone: s.phone === '' ? null : (s.phone ?? null),
        lead_time_days: s.leadTimeDays,
        note: s.note === '' ? null : (s.note ?? null),
      };
      await foreignRowAsNotFound(
        trx
          .insertInto('supplier')
          .values({ ...values, id: s.id, business_id: auth.businessId })
          .onConflict((oc) => oc.column('id').doUpdateSet(values))
          .execute(),
      );
      return { action: 'supplier.saved', metadata: { supplierId: s.id } };
    });
  }

  async upsertPurchaseOrder(
    auth: AuthContext,
    key: string | undefined,
    po: PurchaseOrderInput,
  ): Promise<void> {
    await this.mutate(auth, key, 'po.upsert', { po }, async (trx) => {
      // one writer per order at a time, so two saves cannot both pass the transition check
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`po:${auth.businessId}:${po.id.toLowerCase()}`}, 0))`.execute(
        trx,
      );
      const row = await trx
        .selectFrom('purchase_order')
        .select(['supplier_id', 'status', 'lines', 'expected_at', 'received_at'])
        .where('id', '=', po.id)
        .executeTakeFirst();
      const stored: StoredPurchaseOrder | undefined =
        row === undefined
          ? undefined
          : {
              supplierId: row.supplier_id,
              status: row.status,
              lines: row.lines as PurchaseOrderInput['lines'],
              expectedAt: row.expected_at,
              receivedAt: iso(row.received_at) ?? null,
            };
      const values = {
        supplier_id: po.supplierId,
        status: po.status,
        lines: JSON.stringify(po.lines),
        expected_at: po.expectedAt ?? null,
        // set when the order is received, by the server if the phone sends no time, and then kept.
        // An order already received without a time is not given today's by a repeat.
        received_at:
          po.status === 'received'
            ? (stored?.receivedAt ??
              po.receivedAt ??
              (stored?.status === 'received' ? null : this.clock.now()))
            : null,
      };
      // Written first and checked after: an id of another business must answer 404 whatever the
      // body says, and every refusal below rolls this write back.
      await foreignRowAsNotFound(
        trx
          .insertInto('purchase_order')
          .values({
            ...values,
            id: po.id,
            business_id: auth.businessId,
            created_at: po.createdAt ?? this.clock.now(),
          })
          .onConflict((oc) => oc.column('id').doUpdateSet(values))
          .execute(),
      );
      assertTransition(stored, po);
      const problems = [...shapeProblems(po), ...(await referenceProblems(trx, po))];
      if (problems.length > 0) throw new ApiException('validation_failed', undefined, problems);
      return {
        action: 'purchase_order.saved',
        metadata: { purchaseOrderId: po.id, status: po.status },
      };
    });
  }

  // -------------------------------------------------------------------------------------------
  // alerts, reports, exports
  // -------------------------------------------------------------------------------------------

  /**
   * The alert conditions that hold right now, from the replayed stock log (the authoritative
   * state). Runs inside the caller's transaction so the alerts service can evaluate and store under
   * one lock. Writes nothing.
   */
  async alertConditions(
    trx: Tx,
    businessId: string,
    now: Date = this.clock.now(),
  ): Promise<{ timezone: string; today: string; conditions: AlertCondition[] }> {
    const snap = await this.snapshot(trx, businessId);
    const today = localDate(now, snap.business.timezone);
    return {
      timezone: snap.business.timezone,
      today,
      conditions: computeAlertConditions({ products: snap.products, state: snap.state, today }),
    };
  }

  /**
   * Quantities on hand and the catalogue, from the replayed stock log, for the reports (D-067).
   * Quantities only: no cost or value is computed here. Runs in the caller's transaction.
   */
  async stockPositions(trx: Tx, businessId: string): Promise<StockPositions> {
    const snap = await this.snapshot(trx, businessId);
    const levels = new Map(stockLevels(snap.state).map((l) => [l.productId, l]));
    return {
      business: snap.business,
      products: snap.products,
      events: snap.events,
      state: snap.state,
      onHandBase: (productId) => onHand(snap.state.products.get(productId)),
      nearestExpiry: (productId) => levels.get(productId)?.nearestExpiry,
    };
  }

  async costHistory(
    auth: AuthContext,
    productId?: string,
    supplierId?: string,
  ): Promise<CostHistoryPoint[]> {
    if (!can(auth.role, 'cost.view')) return [];
    const { events } = await this.db.withBusiness(auth.businessId, (trx) =>
      this.log(trx, auth.businessId),
    );
    const out: CostHistoryPoint[] = [];
    for (const e of events) {
      if (e.type !== 'stock_in') continue;
      if (productId !== undefined && e.productId !== productId) continue;
      if (supplierId !== undefined && e.payload.supplierId !== supplierId) continue;
      const total =
        e.payload.totalCostMinor ??
        (e.payload.costPerUnitMinor !== undefined
          ? e.payload.costPerUnitMinor * e.payload.qty
          : undefined);
      if (total === undefined) continue;
      out.push({
        productId: e.productId,
        supplierId: e.payload.supplierId,
        date: e.occurredAt,
        costPerBaseMinor: Math.round(total / e.payload.qtyBase),
      });
    }
    return out;
  }
}

interface ConflictRow {
  id: string;
  kind: Conflict['kind'];
  product_id: string;
  event_id: string | null;
  message: string;
  detected_at: Date | string;
  status: 'open' | 'resolved';
  resolution: 'accepted' | 'adjusted' | 'voided' | null;
}

function toConflict(c: ConflictRow): Conflict {
  return {
    id: c.id,
    kind: c.kind,
    productId: c.product_id,
    eventId: opt(c.event_id),
    message: c.message,
    detectedAt: iso(c.detected_at) ?? '',
    status: c.status,
    resolution: opt(c.resolution),
  };
}

/** The parts of an event that make it "the same event" when its id comes again. */
function canonical(e: ParsedStockEvent): unknown {
  return JSON.parse(
    JSON.stringify({
      type: e.type,
      productId: e.productId,
      occurredAt: e.occurredAt,
      payload: e.payload,
    }),
  );
}

function sameAsStored(
  stored: { type: string; product_id: string | null; payload: unknown; occurred_at: Date },
  e: ParsedStockEvent,
): boolean {
  return isDeepStrictEqual(
    {
      type: stored.type,
      productId: stored.product_id,
      occurredAt: stored.occurred_at.toISOString(),
      payload: stored.payload,
    },
    canonical(e),
  );
}

/** The unit an event names, for the event types that carry one. */
interface EventRefs {
  suppliers: Set<string>;
  orders: Set<string>;
  /** batch id -> product id, from stored deliveries and the deliveries accepted in this request */
  batches: Map<string, string>;
}

function unitIdOf(e: ParsedStockEvent): string | undefined {
  switch (e.type) {
    case 'sale':
    case 'stock_in':
    case 'spoilage':
    case 'count':
    case 'adjustment':
      return e.payload.unitId;
    default:
      return undefined;
  }
}

/** Quantity and base quantity as the device sent them, for events that carry a unit. */
function quantities(e: ParsedStockEvent): { qty: number; base: number } | null {
  switch (e.type) {
    case 'sale':
    case 'stock_in':
    case 'spoilage':
      return { qty: e.payload.qty, base: e.payload.qtyBase };
    case 'count':
      return { qty: e.payload.countedQty, base: e.payload.countedBase };
    case 'adjustment':
      return e.payload.qtyDelta === undefined
        ? null
        : { qty: e.payload.qtyDelta, base: e.payload.qtyBaseDelta };
    default:
      return null;
  }
}

function forbiddenMessage(type: StockEventType): string {
  switch (type) {
    case 'stock_in':
      return 'Only owners and managers can record deliveries.';
    case 'adjustment':
      return 'Only owners and managers can adjust stock.';
    case 'count':
      return 'Only owners and managers can submit a stock count.';
    default:
      return 'You do not have permission to record this.';
  }
}

/** Removes every cost field for roles without `cost.view` (decision D-012). */
export function stripPull(r: PullResponse): PullResponse {
  return {
    ...r,
    stock: r.stock.map((l) => {
      const rest = { ...l };
      delete rest.valueMinor;
      delete rest.lastCostPerBaseMinor;
      return rest;
    }),
    batches: r.batches.map((b): Batch => {
      const rest = { ...b };
      delete rest.costPerBaseMinor;
      return rest;
    }),
    purchaseOrders: r.purchaseOrders.map((po) => ({
      ...po,
      lines: po.lines.map((l) => {
        const rest = { ...l };
        delete rest.expectedCostPerUnitMinor;
        return rest;
      }),
    })),
  };
}

/** DEF-028: a raw pushed event of type count whose payload names a count review. */
function carriesCountReviewId(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const r = raw as { type?: unknown; payload?: unknown };
  return (
    r.type === 'count' &&
    r.payload !== null &&
    typeof r.payload === 'object' &&
    'countReviewId' in r.payload
  );
}

const canonicalDecimal = (s: string): string => trimDecimal(s.replace(/^(-?)0+(?=\d)/, '$1'));

/** Is a re-sent count review the same as the stored one (a retry), or different content (a clash)? */
function sameReview(stored: CountReview, input: CountReviewRequestInput, userId: string): boolean {
  if (stored.countedBy.id !== userId) return false;
  if (stored.scope !== input.scope) return false;
  const label =
    input.label === undefined || input.label === null || input.label.trim() === ''
      ? undefined
      : input.label;
  if (stored.label !== label) return false;
  if (stored.startedAt !== input.startedAt || stored.submittedAt !== input.submittedAt)
    return false;
  if (stored.lines.length !== input.lines.length) return false;
  const key = (l: {
    productId: string;
    unitId: string;
    countedQty: string;
    countedBase: string;
    expectedBase: string;
    countedAt: string;
  }) =>
    [
      l.productId.toLowerCase(),
      l.unitId.toLowerCase(),
      canonicalDecimal(l.countedQty),
      canonicalDecimal(l.countedBase),
      canonicalDecimal(l.expectedBase),
      new Date(l.countedAt).toISOString(),
    ].join('|');
  const a = stored.lines.map(key).sort();
  const b = input.lines.map(key).sort();
  return a.every((x, i) => x === b[i]);
}
