import { z } from 'zod';
import { ApiException, type ErrorDetail } from '../../platform/http/errors.js';
import { isIsoDate } from './domain/dates.js';

/**
 * Request validation for the sync API. The PWA's bodies are nested unions (events, mutations), so
 * they are checked with zod instead of class-validator DTOs. Unknown keys are dropped.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QTY = 1e12;
const MAX_MINOR = 1e15;

export const uuid = z.string().regex(UUID_RE, 'must be a UUID');
const isoDateTime = z
  .string()
  .max(40)
  .refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO-8601 date-time')
  .transform((s) => new Date(s).toISOString());
const isoDate = z.string().refine(isIsoDate, 'must be a date YYYY-MM-DD');
/**
 * D-004: at most 6 decimal places. A JSON number can carry binary noise (3 x 0.1 is
 * 0.30000000000000004), so a value counts as "more than 6 places" only when it is further than 1e-9
 * from its 6-place rounding. Clients that multiply a quantity by a factor stay accepted.
 */
export const hasAtMostSixDecimals = (n: number): boolean =>
  Math.abs(n - Math.round(n * 1e6) / 1e6) < 1e-9;
const SIX_DP = 'must have at most 6 decimal places';
const qty = z.number().min(0).max(MAX_QTY).refine(hasAtMostSixDecimals, SIX_DP);
const positiveQty = z.number().gt(0).max(MAX_QTY).refine(hasAtMostSixDecimals, SIX_DP);
const minor = z.number().int().min(0).max(MAX_MINOR);
const note = z.string().max(500).optional();

const base = {
  id: uuid,
  productId: uuid,
  occurredAt: isoDateTime,
  // informational; the server uses the authenticated user, device and business instead
  businessId: z.string().optional(),
  deviceId: z.string().optional(),
  userId: z.string().optional(),
};

export const stockEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...base,
    type: z.literal('sale'),
    payload: z.object({
      unitId: uuid,
      qty: positiveQty,
      qtyBase: positiveQty,
      unitPriceMinor: minor,
      totalMinor: minor,
    }),
  }),
  z.object({
    ...base,
    type: z.literal('sale_void'),
    payload: z.object({ saleEventId: uuid }),
  }),
  z.object({
    ...base,
    type: z.literal('stock_in'),
    payload: z.object({
      batchId: uuid,
      unitId: uuid,
      qty: positiveQty,
      qtyBase: positiveQty,
      costPerUnitMinor: minor.optional(),
      totalCostMinor: minor.optional(),
      expiryDate: isoDate.optional(),
      supplierId: uuid.optional(),
      purchaseOrderId: uuid.optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal('spoilage'),
    payload: z.object({
      unitId: uuid,
      qty: positiveQty,
      qtyBase: positiveQty,
      reason: z.enum(['expired', 'spoiled', 'damaged', 'pests', 'theft', 'other']),
      note,
      // optional: the batch the loss was taken from (D-062); without it the loss follows FEFO
      batchId: uuid.optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal('adjustment'),
    payload: z
      .object({
        qtyBaseDelta: z
          .number()
          .min(-MAX_QTY)
          .max(MAX_QTY)
          .refine((n) => n !== 0, 'must not be 0')
          .refine(hasAtMostSixDecimals, SIX_DP),
        reason: z.enum(['found', 'correction', 'returned', 'other']),
        note,
        // optional unit snapshot (D-062): the unit the quantity was entered in and the signed
        // quantity in that unit; the server checks it against the unit's factor (unit_mismatch flag)
        unitId: uuid.optional(),
        qtyDelta: z
          .number()
          .min(-MAX_QTY)
          .max(MAX_QTY)
          .refine(hasAtMostSixDecimals, SIX_DP)
          .optional(),
      })
      .refine((p) => p.reason !== 'other' || (p.note ?? '').trim().length >= 3, {
        path: ['note'],
        error: 'a note of at least 3 characters is required when the reason is "other"',
      }),
  }),
  z.object({
    ...base,
    type: z.literal('count'),
    payload: z.object({
      countSessionId: z.string().min(1).max(100),
      // DEF-028: who counted; a client may only name itself (checked against the session)
      countedByUserId: uuid.optional(),
      expectedBase: z.number(),
      countedBase: qty,
      unitId: uuid,
      countedQty: qty,
    }),
  }),
]);
export type ParsedStockEvent = z.infer<typeof stockEventSchema>;

/** GET /sync/pull: the change cursor of an earlier pull, a non-negative integer string. */
export const pullQuerySchema = z
  .object({
    since: z
      .string()
      .regex(/^\d{1,18}$/)
      .optional(),
  })
  .strict();

/** POST .../approve-expired: an optional reason, kept with the approval. Nothing else is accepted. */
export const expiredApprovalSchema = z
  .object({ note: z.string().trim().max(500).optional() })
  .strict();

// ---------- stock count review (DEF-028, D-067): quantities are decimal strings (D-055) ----------

const DECIMAL_RE = /^\d{1,13}(\.\d{1,6})?$/;
const SIGNED_DECIMAL_RE = /^-?\d{1,13}(\.\d{1,6})?$/;
const decimalString = z
  .string()
  .regex(DECIMAL_RE, 'must be a decimal string with at most 6 decimal places')
  .refine((s) => Number(s) <= MAX_QTY, 'is too large');
const signedDecimalString = z
  .string()
  .regex(SIGNED_DECIMAL_RE, 'must be a decimal string with at most 6 decimal places')
  .refine((s) => Math.abs(Number(s)) <= MAX_QTY, 'is too large');

export const countReviewRequestSchema = z
  .object({
    id: uuid,
    // checked against the session, never used as the source of identity or business
    businessId: uuid.optional(),
    countedByUserId: uuid.optional(),
    // informational: the server uses the session's device
    deviceId: z.string().max(100).optional(),
    scope: z.enum(['full', 'partial']),
    // display text: the phone joins the chosen categories, so it can be long; the first 200
    // characters are kept (a longer label must not make the count fail to send)
    label: z
      .string()
      .max(5000)
      .optional()
      .nullable()
      .transform((v) => (v === undefined || v === null ? v : Array.from(v).slice(0, 200).join(''))),
    startedAt: isoDateTime,
    submittedAt: isoDateTime,
    lines: z
      .array(
        z.object({
          productId: uuid,
          unitId: uuid,
          countedQty: decimalString,
          countedBase: decimalString,
          expectedBase: signedDecimalString,
          countedAt: isoDateTime,
        }),
      )
      .min(1)
      .max(1000),
  })
  .refine((r) => Date.parse(r.startedAt) <= Date.parse(r.submittedAt), {
    path: ['submittedAt'],
    error: 'must not be before startedAt',
  })
  .refine((r) => new Set(r.lines.map((l) => l.productId.toLowerCase())).size === r.lines.length, {
    path: ['lines'],
    error: 'each product may be counted only once',
  });
export type CountReviewRequestInput = z.infer<typeof countReviewRequestSchema>;

export const countReviewListQuerySchema = z
  .object({ status: z.enum(['awaiting_confirmation', 'confirmed', 'returned']).optional() })
  .strict();

export const countConfirmSchema = z.object({
  acknowledgeChangesSinceCount: z.boolean().optional(),
  // informational: the server uses the session's device and its own clock
  deviceId: z.string().max(100).optional(),
  confirmedAt: z.string().max(40).optional(),
});

export const countReturnSchema = z.object({ reason: z.string().trim().min(1).max(500) });

export const conflictListQuerySchema = z
  .object({ status: z.enum(['open', 'resolved']).optional() })
  .strict();

export const pushEventsSchema = z.object({
  deviceId: z.string().max(100).optional(),
  events: z.array(z.unknown()).max(500),
});

const unitName = z.string().trim().min(1).max(50);

export const unitSchema = z.object({
  id: uuid,
  productId: z.string().optional(),
  name: unitName,
  factor: z.number().gt(0).max(MAX_QTY),
  isBase: z.boolean(),
  sellPriceMinor: minor.optional().nullable(),
  isDefaultSale: z.boolean(),
  allowFraction: z.boolean(),
});
export type UnitInput = z.infer<typeof unitSchema>;

export const unitsSchema = z
  .array(unitSchema)
  .min(1)
  .max(30)
  .superRefine((units, ctx) => {
    const bases = units.filter((u) => u.isBase);
    if (bases.length !== 1)
      ctx.addIssue({ code: 'custom', message: 'exactly one unit must be the base unit' });
    if (bases.some((u) => u.factor !== 1))
      ctx.addIssue({ code: 'custom', message: 'the base unit must have factor 1' });
    const names = new Set(units.map((u) => u.name.toLowerCase()));
    if (names.size !== units.length)
      ctx.addIssue({ code: 'custom', message: 'unit names must be different' });
  });

const productFields = {
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().max(100),
  sku: z.string().trim().max(64).optional().nullable(),
  barcode: z.string().trim().max(64).optional().nullable(),
  reorderLevelBase: qty,
  isFavourite: z.boolean(),
  photoUrl: z.string().max(400_000).optional().nullable(),
};

export const productPatchSchema = z.object(productFields).partial();
export type ProductPatchInput = z.infer<typeof productPatchSchema>;

export const productCreateSchema = z.object({
  ...productFields,
  id: uuid.optional(),
  units: unitsSchema,
  updatedAt: z.string().optional(),
  deletedAt: z.string().optional(),
});
export type ProductCreateInput = z.infer<typeof productCreateSchema>;

/** The most products one bulk request may carry (the PWA splits larger selections). */
export const PRODUCTS_BULK_MAX = 100;

/** POST /products/bulk (D-077): the PWA's whole products with their client-generated ids. */
export const productBulkSchema = z.object({
  products: z
    .array(productCreateSchema.required({ id: true }))
    .min(1)
    .max(PRODUCTS_BULK_MAX)
    .superRefine((products, ctx) => {
      const productIds = new Set<string>();
      const unitIds = new Set<string>();
      products.forEach((p, i) => {
        if (productIds.has(p.id.toLowerCase()))
          ctx.addIssue({ code: 'custom', path: [i, 'id'], message: 'is used twice' });
        productIds.add(p.id.toLowerCase());
        p.units.forEach((u, j) => {
          if (unitIds.has(u.id.toLowerCase()))
            ctx.addIssue({ code: 'custom', path: [i, 'units', j, 'id'], message: 'is used twice' });
          unitIds.add(u.id.toLowerCase());
        });
      });
    }),
});
export type ProductBulkInput = z.infer<typeof productBulkSchema>;

export const supplierSchema = z.object({
  id: uuid,
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(40).optional().nullable(),
  leadTimeDays: z.number().int().min(0).max(365),
  note: z.string().max(1000).optional().nullable(),
  updatedAt: z.string().optional(),
});
export type SupplierInput = z.infer<typeof supplierSchema>;

export const purchaseOrderSchema = z.object({
  id: uuid,
  supplierId: uuid,
  status: z.enum(['draft', 'sent', 'received', 'cancelled']),
  lines: z
    .array(
      z.object({
        productId: uuid,
        unitId: uuid,
        qty: positiveQty,
        expectedCostPerUnitMinor: minor.optional(),
        receivedQty: qty.optional(),
      }),
    )
    .max(500),
  createdAt: isoDateTime.optional(),
  expectedAt: isoDate.optional().nullable(),
  receivedAt: isoDateTime.optional().nullable(),
  updatedAt: z.string().optional(),
});
export type PurchaseOrderInput = z.infer<typeof purchaseOrderSchema>;

export const conflictResolutionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept') }),
  z.object({ action: z.literal('adjust'), qtyBase: qty }),
  z.object({ action: z.literal('void') }),
]);

export const movementsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before: uuid.transform((v) => v.toLowerCase()).optional(),
});

export const costHistoryQuerySchema = z.object({
  productId: uuid.optional(),
  supplierId: uuid.optional(),
});

export function issuesToDetails(issues: readonly z.core.$ZodIssue[]): ErrorDetail[] {
  return issues.map((i) => ({
    field: i.path.map(String).join('.'),
    rule: i.code,
    message: i.message,
  }));
}

/** Parses `value` or throws the standard 400 `validation_failed` error. */
export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success)
    throw new ApiException('validation_failed', undefined, issuesToDetails(r.error.issues));
  return r.data;
}
