import { z } from 'zod';

const uuid = z.guid();

/** Quantities on new contracts are exact decimal strings, never JSON numbers (D-055). */
export const decimalString = z
  .string()
  .regex(/^\d{1,14}(\.\d{1,6})?$/, 'a decimal string with at most 6 places, e.g. "2.5"');

/** Query string of GET /products. Unknown parameters are refused. */
export const productListQuerySchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    categoryId: uuid.optional(),
    archived: z.enum(['exclude', 'include', 'only']).default('exclude'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().max(600).optional(),
  })
  .strict();
export type ProductListQuery = z.output<typeof productListQuerySchema>;

/** Query string of GET /products/:id/convert; quantities are decimal strings, never floats. */
export const convertQuerySchema = z
  .object({
    qty: decimalString,
    from: z.string().trim().min(1).max(100),
    to: z.string().trim().min(1).max(100),
  })
  .strict();
export type ConvertQuery = z.output<typeof convertQuerySchema>;

export const catalogueQuerySchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    category: z.string().trim().max(100).optional(),
  })
  .strict();

const categoryName = z.string().trim().min(1).max(100);

export const categoryCreateSchema = z.object({ id: uuid.optional(), name: categoryName }).strict();
export const categoryRenameSchema = z.object({ name: categoryName }).strict();

export const MAX_BULK_ITEMS = 100;

const bulkItem = z
  .object({
    templateKey: z.string().trim().min(1).max(100),
    /** client-generated product id, so retries and offline devices agree on it */
    id: uuid,
    name: z.string().trim().min(1).max(200).optional(),
    category: z.string().trim().min(1).max(100).optional(),
    sku: z.string().trim().min(1).max(64).optional(),
    barcode: z.string().trim().min(1).max(64).optional(),
    /** exact decimal string in the base unit (D-055), at most 6 places */
    reorderLevelBase: decimalString.default('0'),
    isFavourite: z.boolean().default(false),
    /** selling price per unit, in minor units, keyed by the template's unit name */
    prices: z.record(z.string().max(50), z.number().int().min(0).max(1e12)).optional(),
  })
  .strict();

export const bulkFromCatalogueSchema = z
  .object({ items: z.array(bulkItem).min(1).max(MAX_BULK_ITEMS) })
  .strict()
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.items.forEach((item, index) => {
      const id = item.id.toLowerCase();
      if (seen.has(id))
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'id'],
          message: 'each product needs its own id',
        });
      seen.add(id);
    });
  });
export type BulkFromCatalogueInput = z.output<typeof bulkFromCatalogueSchema>;
