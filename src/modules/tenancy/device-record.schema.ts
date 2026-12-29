import { z } from 'zod';

/** The kinds of unsent change the PWA can throw away (its event types and queued mutations). */
export const DISCARD_KINDS = [
  'sale',
  'sale_void',
  'stock_in',
  'spoilage',
  'adjustment',
  'count',
  'units.replace',
  'product.update',
  'product.create',
  'product.delete',
  'products.createMany',
  'audit.record',
  'count.submit_for_review',
  'supplier.upsert',
  'po.upsert',
] as const;
export const DiscardKind = z.enum(DISCARD_KINDS);

export const MAX_DISCARD_ITEMS = 500;
/** a name is stored cut to this; a longer one is accepted, because refusing loses the whole record */
export const MAX_DISCARD_NAME = 80;
/** a phone may join several names into one; the body limit is the real bound */
const MAX_DISCARD_NAME_SENT = 10_000;
/** whole request, in bytes; larger is refused before it is read */
export const MAX_DISCARD_BODY_BYTES = 128 * 1024;

/** Text a person typed: bounded, not blank, and no control characters or broken surrogates. */
const typed = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v), 'contains characters that are not text');
const quantity = z.number().min(-1e12).max(1e12);
const item = z.object({
  kind: DiscardKind,
  id: z.uuid(),
  productId: z.uuid().optional(),
  productName: typed(MAX_DISCARD_NAME_SENT).optional(),
  qty: quantity.optional(),
  unitId: z.uuid().optional(),
  unitName: typed(50).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
});
export type DiscardItemInput = z.infer<typeof item>;

/**
 * POST /audit/device-records: the PWA's `DeviceAuditRecord` (FE-04.5). Only the fields below are
 * read. Anything else it sends (names of people, role, its own device id and time) is dropped: the
 * server takes the actor and the device from the signed-in session and uses its own clock (D-079).
 */
export const deviceRecordSchema = z.object({
  id: z.uuid(),
  businessId: z.uuid(),
  action: z.literal('outbox.discard'),
  byUserId: z.uuid(),
  ofUserId: z.uuid(),
  counts: z
    .partialRecord(DiscardKind, z.number().int().min(1).max(100_000))
    .refine((c) => Object.keys(c).length >= 1, 'at least one kind'),
  items: z.array(item).max(MAX_DISCARD_ITEMS),
});
export type DeviceRecordInput = z.infer<typeof deviceRecordSchema>;
