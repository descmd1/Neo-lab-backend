/**
 * Wire types of the PWA sync contract. They mirror the frontend's `src/lib/api/contract.ts`
 * field for field: the PWA sends and receives exactly these shapes.
 *
 * Conventions: money is an integer in minor units (`*Minor`); quantities are decimals in the
 * product's base unit (`*Base`); ids are UUIDs; stock event ids are generated on the device.
 * Cost fields are optional because they are removed for roles without `cost.view`.
 */

export type Role = 'owner' | 'manager' | 'attendant';
export type ISODate = string;
export type ISODateTime = string;

export interface Unit {
  id: string;
  productId: string;
  name: string;
  factor: number;
  isBase: boolean;
  sellPriceMinor?: number;
  isDefaultSale: boolean;
  allowFraction: boolean;
}

export interface Product {
  id: string;
  name: string;
  category: string;
  photoUrl?: string;
  sku?: string;
  reorderLevelBase: number;
  isFavourite: boolean;
  deletedAt?: ISODateTime;
  updatedAt: ISODateTime;
}

export type ProductPatch = Partial<
  Pick<Product, 'reorderLevelBase' | 'isFavourite' | 'name' | 'category' | 'sku' | 'photoUrl'>
>;

export interface ProductWithUnits extends Product {
  units: Unit[];
}

export interface CatalogueTemplate {
  key: string;
  name: string;
  category: string;
  units: Pick<Unit, 'name' | 'factor' | 'isBase' | 'isDefaultSale' | 'allowFraction'>[];
}

export interface Batch {
  id: string;
  productId: string;
  receivedAt: ISODateTime;
  expiryDate?: ISODate;
  qtyReceivedBase: number;
  qtyRemainingBase: number;
  costPerBaseMinor?: number;
  supplierId?: string;
}

/**
 * One stock movement of a product, in replay order (D-057). New contract (D-053): quantities are
 * exact decimal strings in base units. Cost fields are removed for roles without cost.view.
 */
export interface StockMovement {
  eventId: string;
  type: StockEventType;
  occurredAt: ISODateTime;
  receivedAt: ISODateTime;
  /** server ingestion sequence (decimal string); not the replay order */
  seq: string;
  userId: string;
  deviceId: string;
  /** signed change of on-hand stock; for a count, the variance */
  deltaBase: string;
  reason?: string;
  note?: string;
  /** stock_in: the batch it created */
  batchId?: string;
  expiryDate?: ISODate;
  /** sale_void: the sale it reverses; sale: true once voided */
  reversesEventId?: string;
  voided?: boolean;
  /** counts */
  countSessionId?: string;
  expectedBase?: string;
  countedBase?: string;
  reportedExpectedBase?: string;
  /** open or resolved out_of_order flag on this event, if any */
  outOfOrder?: boolean;
  /** which batches the removal came from; batchId null is stock without a batch (or a shortfall) */
  allocations?: { batchId: string | null; qtyBase: string; costPerBaseMinor?: number }[];
}

export interface CountVarianceLine {
  eventId: string;
  productId: string;
  occurredAt: ISODateTime;
  seq: string;
  countedBase: string;
  /** what the server replayed as on hand just before the count */
  expectedBase: string;
  reportedExpectedBase: string;
  varianceBase: string;
  outOfOrder: boolean;
}

export interface StockLevel {
  productId: string;
  qtyOnHandBase: number;
  looseQtyBase: number;
  nearestExpiry?: ISODate;
  valueMinor?: number;
  lastCostPerBaseMinor?: number;
}

export type SpoilageReason = 'expired' | 'spoiled' | 'damaged' | 'pests' | 'theft' | 'other';
export type AdjustmentReason = 'found' | 'correction' | 'returned' | 'other';

interface EventBase<T extends string, P> {
  id: string;
  type: T;
  businessId: string;
  productId: string;
  deviceId: string;
  userId: string;
  occurredAt: ISODateTime;
  payload: P;
}

export type SaleEvent = EventBase<
  'sale',
  { unitId: string; qty: number; qtyBase: number; unitPriceMinor: number; totalMinor: number }
>;
export type SaleVoidEvent = EventBase<'sale_void', { saleEventId: string }>;
export type StockInEvent = EventBase<
  'stock_in',
  {
    batchId: string;
    unitId: string;
    qty: number;
    qtyBase: number;
    costPerUnitMinor?: number;
    totalCostMinor?: number;
    expiryDate?: ISODate;
    supplierId?: string;
    purchaseOrderId?: string;
  }
>;
export type SpoilageEvent = EventBase<
  'spoilage',
  {
    unitId: string;
    qty: number;
    qtyBase: number;
    reason: SpoilageReason;
    note?: string;
    /** optional: take the loss from this batch first (D-062) */
    batchId?: string;
  }
>;
export type AdjustmentEvent = EventBase<
  'adjustment',
  {
    qtyBaseDelta: number;
    reason: AdjustmentReason;
    note?: string;
    /** optional unit snapshot (D-062): unit and signed quantity as entered */
    unitId?: string;
    qtyDelta?: number;
  }
>;
export type CountEvent = EventBase<
  'count',
  {
    countSessionId: string;
    /** DEF-028: who counted, when the event's author (userId) is the Owner or Manager who confirmed */
    countedByUserId?: string;
    /** DEF-028: set by the server only, on the events a confirmed count review posts */
    countReviewId?: string;
    expectedBase: number;
    countedBase: number;
    unitId: string;
    countedQty: number;
  }
>;

export type StockEvent =
  SaleEvent | SaleVoidEvent | StockInEvent | SpoilageEvent | AdjustmentEvent | CountEvent;

export type StockEventType = StockEvent['type'];

export interface PushEventsResponse {
  accepted: string[];
  duplicates: string[];
  rejected: { id: string; code: string; message: string }[];
}

/**
 * `out_of_order` (D-057): an event was applied although it is dated before a count of the same
 * product that the server stored earlier, so the count may already include it.
 */
export type ConflictKind =
  'negative_stock' | 'product_deleted' | 'out_of_order' | 'clock_suspect' | 'unit_mismatch';

export interface Conflict {
  id: string;
  kind: ConflictKind;
  productId: string;
  eventId?: string;
  message: string;
  detectedAt: ISODateTime;
  status: 'open' | 'resolved';
  resolution?: 'accepted' | 'adjusted' | 'voided';
}

export type ConflictResolution =
  { action: 'accept' } | { action: 'adjust'; qtyBase: number } | { action: 'void' };

export interface Supplier {
  id: string;
  name: string;
  phone?: string;
  leadTimeDays: number;
  note?: string;
  updatedAt: ISODateTime;
}

export interface PurchaseOrderLine {
  productId: string;
  unitId: string;
  qty: number;
  expectedCostPerUnitMinor?: number;
  receivedQty?: number;
}

export interface PurchaseOrder {
  id: string;
  supplierId: string;
  status: 'draft' | 'sent' | 'received' | 'cancelled';
  lines: PurchaseOrderLine[];
  createdAt: ISODateTime;
  expectedAt?: ISODate;
  receivedAt?: ISODateTime;
  updatedAt: ISODateTime;
}

export interface PullResponse {
  /** the business's event sequence (unchanged meaning) */
  cursor: string;
  /**
   * Send this back as `?since=` to get only what changed (D-058). Taken before anything else is
   * read, so a change committed while the pull runs is returned again next time, never skipped.
   */
  changeCursor: string;
  serverTime: ISODateTime;
  full: boolean;
  products: ProductWithUnits[];
  stock: StockLevel[];
  batches: Batch[];
  conflicts: Conflict[];
  suppliers: Supplier[];
  purchaseOrders: PurchaseOrder[];
  users: { id: string; name: string; role: Role }[];
}

export interface Alert {
  id: string;
  kind: 'low_stock' | 'near_expiry';
  productId: string;
  batchId?: string;
  message: string;
  createdAt: ISODateTime;
}

export interface ProductFigure {
  productId: string;
  name: string;
  qtyBase: number;
  baseUnitName: string;
  salesMinor: number;
}

export interface ReportSummary {
  from: ISODate;
  to: ISODate;
  currency: string;
  salesMinor: number;
  salesCount: number;
  costOfSalesMinor?: number;
  grossProfitMinor?: number;
  marginPct?: number;
  wasteValueMinor?: number;
  stockValueMinor?: number;
  daily: { date: ISODate; salesMinor: number }[];
  topSellers: ProductFigure[];
  slowMovers: ProductFigure[];
  wasteByReason: { reason: SpoilageReason; valueMinor: number; count: number }[];
  reorder: {
    productId: string;
    name: string;
    onHandBase: number;
    reorderLevelBase: number;
    baseUnitName: string;
  }[];
  generatedAt: ISODateTime;
}

export interface CostHistoryPoint {
  productId: string;
  supplierId?: string;
  date: ISODateTime;
  costPerBaseMinor: number;
}

export type CsvExportKind = 'summary' | 'stock' | 'sales';

// ---------- STOCK COUNT REVIEW (DEF-028, D-067) ----------
// Quantities are exact decimal strings (D-055, at most 6 places). The counter is always the
// signed-in person who sent the count; the confirmer is the Owner or Manager who confirmed it.

/** A quantity as an exact decimal string, e.g. "2", "12.5", "0.125". */
export type DecimalString = string;

export type CountReviewStatus = 'awaiting_confirmation' | 'confirmed' | 'returned';
export type CountStaleReason = 'age_threshold_exceeded' | 'stock_movement_detected';

export interface CountReviewLine {
  productId: string;
  unitId: string;
  countedQty: DecimalString;
  countedBase: DecimalString;
  /** what the counter's phone expected; informational */
  expectedBase: DecimalString;
  /** when this product was counted (the confirmation events keep this time) */
  countedAt: ISODateTime;
  /** awaiting reviews only: what happened to this product after countedAt */
  changesSinceCount?: {
    salesBase: DecimalString;
    otherMovementsBase: DecimalString;
    movementCount: number;
    lastMovementAt?: ISODateTime;
  };
}

export interface CountReview {
  id: string;
  businessId: string;
  status: CountReviewStatus;
  countedBy: { id: string; name: string };
  deviceId: string;
  scope: 'full' | 'partial';
  label?: string;
  startedAt: ISODateTime;
  submittedAt: ISODateTime;
  lines: CountReviewLine[];
  confirmedBy?: { id: string; name: string };
  confirmedAt?: ISODateTime;
  eventIds?: string[];
  returnedBy?: { id: string; name: string };
  returnedAt?: ISODateTime;
  returnReason?: string;
  /** awaiting reviews only: the server's staleness verdict (the phone never computes it) */
  stale?: boolean;
  staleReasons?: CountStaleReason[];
  /** the server's single central setting, returned so the phone can explain the warning */
  staleThresholdHours: number;
}
