import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import {
  duplicateNameError,
  lockProductNames,
  productNameHolder,
} from '../inventory/product-names.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../auth/audit.service.js';
import type { CatalogueTemplate } from '../inventory/domain/contract.js';
import { catalogueTemplates } from '../inventory/domain/templates.js';
import { InventoryService } from '../inventory/inventory.service.js';
import type { UnitInput } from '../inventory/schemas.js';
import type {
  BulkFromCatalogueInput,
  ConvertQuery,
  ProductListQuery,
} from './catalogue.schemas.js';
import { convertQuantity, formatDecimal, parseDecimal, toBase } from './domain/convert.js';
import {
  decodeDataUrl,
  PHOTO_EXTENSION,
  PHOTO_TYPES,
  sniffPhotoType,
  type PhotoType,
} from './photo.js';
import { decodeCursor, encodeCursor, escapeLike } from './search.js';
import { OBJECT_STORAGE, type ObjectStorage } from './storage/object-storage.js';

const num = (v: string | number | null | undefined): number =>
  v === null || v === undefined ? 0 : Number(v);
const iso = (d: Date | string | null | undefined): string | undefined =>
  d === null || d === undefined ? undefined : (d instanceof Date ? d : new Date(d)).toISOString();

/**
 * A unit on the catalogue endpoints. Unlike the PWA sync contract (numbers), the factor is an exact
 * decimal string (D-055): at most 6 decimal places, no float rounding. Prices stay integers.
 */
export interface UnitView {
  id: string;
  productId: string;
  name: string;
  /** base units in one of this unit, e.g. "0.25" */
  factor: string;
  isBase: boolean;
  sellPriceMinor?: number;
  isDefaultSale: boolean;
  allowFraction: boolean;
}

/** What a product looks like on the catalogue endpoints (field names as in the PWA contract). */
export interface ProductView {
  id: string;
  name: string;
  categoryId: string | null;
  category: string;
  sku?: string;
  barcode?: string;
  /** exact decimal string in the base unit, e.g. "12.5" */
  reorderLevelBase: string;
  isFavourite: boolean;
  /** where to fetch the photo with the same bearer token; null when the product has none */
  photo: { path: string } | null;
  deletedAt?: string;
  updatedAt: string;
  units: UnitView[];
}

export interface ProductPage {
  items: ProductView[];
  nextCursor: string | null;
}

export interface CategoryView {
  id: string;
  name: string;
  productCount: number;
}

export interface BulkResult {
  templateKey: string;
  id: string;
  status: 'created' | 'exists' | 'duplicate_name';
  unitIds: string[];
  /** only for `duplicate_name` */
  existingProductId?: string;
}

export interface ConversionView {
  productId: string;
  qty: string;
  from: { id: string; name: string; factor: string };
  to: { id: string; name: string; factor: string; allowFraction: boolean };
  result: string;
  /** the same quantity in the product's base unit */
  baseQty: string;
}

export interface CatalogueEntry extends CatalogueTemplate {
  /** true when the business already has an active product with this name */
  alreadyAdded: boolean;
}

export interface PhotoFile {
  data: Buffer;
  contentType: string;
  etag: string;
}

/** numeric(20,6) as the driver returns it ("0.250000") to the shortest exact form ("0.25"). */
function decimalText(v: string | number | null | undefined): string {
  const parsed = v === null || v === undefined ? 0n : parseDecimal(String(v));
  return formatDecimal(parsed ?? 0n);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class CatalogueService {
  constructor(
    private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    @Inject(OBJECT_STORAGE) private readonly storage: ObjectStorage,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // -------------------------------------------------------------------------------------------
  // products: list, search, read
  // -------------------------------------------------------------------------------------------

  async listProducts(auth: AuthContext, query: ProductListQuery): Promise<ProductPage> {
    const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    if (query.cursor !== undefined && cursor === undefined)
      throw new ApiException('validation_failed', undefined, [
        { field: 'cursor', rule: 'invalid', message: 'not a cursor this server produced' },
      ]);
    const q = query.q === undefined || query.q === '' ? undefined : query.q.toLowerCase();
    const contains = q === undefined ? undefined : `%${escapeLike(q)}%`;
    const prefix = q === undefined ? undefined : `${escapeLike(q)}%`;

    return this.db.withBusiness(auth.businessId, async (trx) => {
      const rank =
        q === undefined
          ? sql<number>`0`
          : sql<number>`CASE
              WHEN lower(product.name) = ${q} OR lower(product.sku) = ${q} OR lower(product.barcode) = ${q} THEN 0
              WHEN lower(product.name) LIKE ${prefix} ESCAPE '\\' THEN 1
              ELSE 2 END`;
      let qb = trx
        .selectFrom('product')
        .leftJoin('category', 'category.id', 'product.category_id')
        .select([
          'product.id',
          'product.name',
          'product.sku',
          'product.barcode',
          'product.reorder_level',
          'product.is_favourite',
          'product.photo_key',
          'product.photo_url',
          'product.archived_at',
          'product.updated_at',
          'product.category_id',
          'category.name as category_name',
          sql<string>`lower(product.name)`.as('name_key'),
          rank.as('match_rank'),
        ]);
      if (query.archived === 'exclude') qb = qb.where('product.archived_at', 'is', null);
      if (query.archived === 'only') qb = qb.where('product.archived_at', 'is not', null);
      if (query.categoryId !== undefined)
        qb = qb.where('product.category_id', '=', query.categoryId);
      if (contains !== undefined)
        qb = qb.where(
          sql<boolean>`(lower(product.name) LIKE ${contains} ESCAPE '\\'
            OR lower(product.sku) LIKE ${contains} ESCAPE '\\'
            OR lower(product.barcode) LIKE ${contains} ESCAPE '\\')`,
        );
      if (cursor !== undefined)
        qb = qb.where(
          sql<boolean>`(${rank}, lower(product.name), product.id) > (${cursor.r}::int, ${cursor.n}::text, ${cursor.i}::uuid)`,
        );
      const rows = await qb
        .orderBy(sql`match_rank`)
        .orderBy(sql`lower(product.name)`)
        .orderBy('product.id')
        .limit(query.limit + 1)
        .execute();

      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const units = await this.unitsFor(
        trx,
        page.map((r) => r.id),
      );
      return {
        items: page.map((r) => toView(r, units.get(r.id) ?? [])),
        nextCursor:
          rows.length > query.limit && last !== undefined
            ? encodeCursor({ r: last.match_rank, n: last.name_key, i: last.id })
            : null,
      };
    });
  }

  async getProduct(auth: AuthContext, id: string): Promise<ProductView> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const row = await this.productRow(trx, id);
      const units = await this.unitsFor(trx, [id]);
      return toView(row, units.get(id) ?? []);
    });
  }

  async listUnits(auth: AuthContext, productId: string): Promise<UnitView[]> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      await this.productRow(trx, productId);
      return (await this.unitsFor(trx, [productId])).get(productId) ?? [];
    });
  }

  async restoreProduct(auth: AuthContext, id: string): Promise<void> {
    await this.db.withBusiness(auth.businessId, async (trx) => {
      await lockProductNames(trx, auth.businessId);
      const row = await this.productRow(trx, id);
      if (row.archived_at !== null) {
        const holder = await productNameHolder(trx, row.name, id);
        if (holder !== undefined) throw duplicateNameError(holder);
      }
      await trx.updateTable('product').set({ archived_at: null }).where('id', '=', id).execute();
    });
  }

  private async productRow(trx: Tx, id: string) {
    const row = await trx
      .selectFrom('product')
      .leftJoin('category', 'category.id', 'product.category_id')
      .select([
        'product.id',
        'product.name',
        'product.sku',
        'product.barcode',
        'product.reorder_level',
        'product.is_favourite',
        'product.photo_key',
        'product.photo_url',
        'product.archived_at',
        'product.updated_at',
        'product.category_id',
        'category.name as category_name',
      ])
      .where('product.id', '=', id)
      .executeTakeFirst();
    if (row === undefined) throw new ApiException('not_found', 'Product not found.');
    return row;
  }

  private async unitsFor(trx: Tx, productIds: string[]): Promise<Map<string, UnitView[]>> {
    const byProduct = new Map<string, UnitView[]>();
    if (productIds.length === 0) return byProduct;
    const rows = await trx
      .selectFrom('unit')
      .selectAll()
      .where('product_id', 'in', productIds)
      .where('active', '=', true)
      .orderBy('factor')
      .orderBy('label')
      .execute();
    for (const u of rows) {
      const list = byProduct.get(u.product_id) ?? [];
      list.push({
        id: u.id,
        productId: u.product_id,
        name: u.label,
        factor: decimalText(u.factor),
        isBase: u.is_base,
        ...(u.default_price_minor === null ? {} : { sellPriceMinor: num(u.default_price_minor) }),
        isDefaultSale: u.is_default_sale,
        allowFraction: u.allow_fraction,
      });
      byProduct.set(u.product_id, list);
    }
    return byProduct;
  }

  // -------------------------------------------------------------------------------------------
  // unit conversion
  // -------------------------------------------------------------------------------------------

  async convert(auth: AuthContext, productId: string, q: ConvertQuery): Promise<ConversionView> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      await this.productRow(trx, productId);
      const rows = await trx
        .selectFrom('unit')
        .select(['id', 'label', 'factor', 'is_base', 'allow_fraction'])
        .where('product_id', '=', productId)
        .where('active', '=', true)
        .execute();
      const find = (ref: string, field: string) => {
        const wanted = ref.toLowerCase();
        const unit = UUID.test(ref)
          ? rows.find((u) => u.id === wanted)
          : rows.find((u) => u.label.toLowerCase() === wanted);
        if (unit === undefined)
          throw new ApiException('validation_failed', undefined, [
            { field, rule: 'unknown_unit', message: 'not an active unit of this product' },
          ]);
        return unit;
      };
      const from = find(q.from, 'from');
      const to = find(q.to, 'to');
      const qty = parseDecimal(q.qty);
      const fromFactor = parseDecimal(from.factor);
      const toFactor = parseDecimal(to.factor);
      if (
        qty === undefined ||
        fromFactor === undefined ||
        toFactor === undefined ||
        toFactor === 0n
      )
        throw new ApiException('validation_failed', undefined, [
          { field: 'qty', rule: 'invalid', message: 'cannot be converted' },
        ]);
      return {
        productId,
        qty: formatDecimal(qty),
        from: { id: from.id, name: from.label, factor: formatDecimal(fromFactor) },
        to: {
          id: to.id,
          name: to.label,
          factor: formatDecimal(toFactor),
          allowFraction: to.allow_fraction,
        },
        result: formatDecimal(convertQuantity(qty, fromFactor, toFactor)),
        baseQty: formatDecimal(toBase(qty, fromFactor)),
      };
    });
  }

  // -------------------------------------------------------------------------------------------
  // categories
  // -------------------------------------------------------------------------------------------

  async listCategories(auth: AuthContext): Promise<CategoryView[]> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const rows = await trx
        .selectFrom('category')
        .leftJoin('product', (j) =>
          j.onRef('product.category_id', '=', 'category.id').on('product.archived_at', 'is', null),
        )
        .select(['category.id', 'category.name', sql<string>`count(product.id)`.as('n')])
        .groupBy(['category.id', 'category.name'])
        .orderBy(sql`lower(category.name)`)
        .orderBy('category.id')
        .execute();
      return rows.map((r) => ({ id: r.id, name: r.name, productCount: Number(r.n) }));
    });
  }

  /** Creates a category, or returns the one that already has this name (any letter case). */
  async createCategory(
    auth: AuthContext,
    input: { id?: string | undefined; name: string },
  ): Promise<CategoryView> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const existing = await trx
        .selectFrom('category')
        .select(['id', 'name'])
        .where(sql<boolean>`lower(name) = lower(${input.name})`)
        .executeTakeFirst();
      if (existing !== undefined) {
        if (input.id !== undefined && input.id.toLowerCase() !== existing.id)
          throw new ApiException('conflict', 'A category with that name already exists.');
        return {
          id: existing.id,
          name: existing.name,
          productCount: await this.countIn(trx, existing.id),
        };
      }
      if (input.id !== undefined) {
        const taken = await trx
          .selectFrom('category')
          .select('id')
          .where('id', '=', input.id)
          .executeTakeFirst();
        if (taken !== undefined) throw new ApiException('conflict', 'That id is already used.');
      }
      const created = await trx
        .insertInto('category')
        .values({
          ...(input.id === undefined ? {} : { id: input.id }),
          business_id: auth.businessId,
          name: input.name,
        })
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();
      return { id: created.id, name: created.name, productCount: 0 };
    });
  }

  async renameCategory(auth: AuthContext, id: string, name: string): Promise<CategoryView> {
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const updated = await trx
        .updateTable('category')
        .set({ name })
        .where('id', '=', id)
        .returning(['id', 'name'])
        .executeTakeFirst();
      if (updated === undefined) throw new ApiException('not_found', 'Category not found.');
      return { id: updated.id, name: updated.name, productCount: await this.countIn(trx, id) };
    });
  }

  async deleteCategory(auth: AuthContext, id: string): Promise<void> {
    await this.db.withBusiness(auth.businessId, async (trx) => {
      const found = await trx
        .selectFrom('category')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (found === undefined) throw new ApiException('not_found', 'Category not found.');
      // archived products keep their category too: they stay resolvable forever (D-015)
      const used = await trx
        .selectFrom('product')
        .select('id')
        .where('category_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (used !== undefined)
        throw new ApiException('conflict', 'This category is still used by products.');
      await trx.deleteFrom('category').where('id', '=', id).execute();
    });
  }

  private async countIn(trx: Tx, categoryId: string): Promise<number> {
    const r = await trx
      .selectFrom('product')
      .select(sql<string>`count(*)`.as('n'))
      .where('category_id', '=', categoryId)
      .where('archived_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  // -------------------------------------------------------------------------------------------
  // seeded catalogue and bulk add (BE-08)
  // -------------------------------------------------------------------------------------------

  async catalogue(
    auth: AuthContext,
    filter: { q?: string | undefined; category?: string | undefined },
  ): Promise<CatalogueEntry[]> {
    const q = filter.q?.toLowerCase() ?? '';
    const category = filter.category?.toLowerCase() ?? '';
    const have = await this.db.withBusiness(auth.businessId, async (trx) => {
      const rows = await trx
        .selectFrom('product')
        .select(sql<string>`lower(name)`.as('k'))
        .where('archived_at', 'is', null)
        .execute();
      return new Set(rows.map((r) => r.k));
    });
    return catalogueTemplates()
      .filter(
        (t) =>
          (q === '' || t.name.toLowerCase().includes(q) || t.key.includes(q)) &&
          (category === '' || t.category.toLowerCase() === category),
      )
      .map((t) => ({ ...t, alreadyAdded: have.has(t.name.toLowerCase()) }));
  }

  /**
   * Adds products from the seeded catalogue in one transaction: all of them or none. Ids come from
   * the client, so sending the same request again changes nothing and returns `exists` for them.
   */
  async addFromCatalogue(auth: AuthContext, input: BulkFromCatalogueInput): Promise<BulkResult[]> {
    const templates = new Map(catalogueTemplates().map((t) => [t.key, t]));
    const problems = input.items.flatMap((item, index) => {
      const t = templates.get(item.templateKey);
      if (t === undefined)
        return [
          {
            field: `items.${index}.templateKey`,
            rule: 'unknown_template',
            message: 'not in the catalogue',
          },
        ];
      const names = new Set(t.units.map((u) => u.name.toLowerCase()));
      return Object.keys(item.prices ?? {})
        .filter((k) => !names.has(k.toLowerCase()))
        .map((k) => ({
          field: `items.${index}.prices`,
          rule: 'unknown_unit',
          message: `"${k.slice(0, 50)}" is not a unit of ${t.name}`,
        }));
    });
    if (problems.length > 0) throw new ApiException('validation_failed', undefined, problems);

    return this.db.withBusiness(auth.businessId, async (trx) => {
      await lockProductNames(trx, auth.businessId);
      const results: BulkResult[] = [];
      for (const item of input.items) {
        const t = templates.get(item.templateKey);
        if (t === undefined) continue;
        const id = item.id.toLowerCase();
        const existing = await trx
          .selectFrom('product')
          .select('id')
          .where('id', '=', id)
          .executeTakeFirst();
        if (existing !== undefined) {
          results.push({
            templateKey: t.key,
            id,
            status: 'exists',
            unitIds: await this.activeUnitIds(trx, id),
          });
          continue;
        }
        const name = item.name ?? t.name;
        const holder = await productNameHolder(trx, name);
        if (holder !== undefined) {
          results.push({
            templateKey: t.key,
            id,
            status: 'duplicate_name',
            unitIds: [],
            existingProductId: holder,
          });
          continue;
        }
        const prices = new Map(
          Object.entries(item.prices ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const units: UnitInput[] = t.units.map((u) => {
          const price = prices.get(u.name.toLowerCase());
          return {
            id: randomUUID(),
            name: u.name,
            factor: u.factor,
            isBase: u.isBase,
            isDefaultSale: u.isDefaultSale,
            allowFraction: u.allowFraction,
            ...(price === undefined ? {} : { sellPriceMinor: price }),
          };
        });
        await this.inventory.insertProduct(trx, auth.businessId, {
          id,
          name,
          category: item.category ?? t.category,
          sku: item.sku ?? null,
          barcode: item.barcode ?? null,
          reorderLevelBase: item.reorderLevelBase,
          isFavourite: item.isFavourite,
          units,
        });
        results.push({
          templateKey: t.key,
          id,
          status: 'created',
          unitIds: units.map((u) => u.id),
        });
      }
      const created = results.filter((r) => r.status === 'created').length;
      if (created > 0) {
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: 'catalogue.bulk_added',
          outcome: 'success',
          metadata: { created, skipped: results.length - created },
        });
      }
      return results;
    });
  }

  private async activeUnitIds(trx: Tx, productId: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('unit')
      .select('id')
      .where('product_id', '=', productId)
      .where('active', '=', true)
      .orderBy('factor')
      .orderBy('label')
      .execute();
    return rows.map((r) => r.id);
  }

  // -------------------------------------------------------------------------------------------
  // photos (BE-07, D-016): bytes go through the storage port, only the key is stored
  // -------------------------------------------------------------------------------------------

  async setPhoto(
    auth: AuthContext,
    productId: string,
    data: Buffer,
    declaredType: string,
  ): Promise<{ path: string; bytes: number; contentType: PhotoType }> {
    if (data.length === 0)
      throw new ApiException('validation_failed', undefined, [
        { field: 'body', rule: 'empty', message: 'no image was sent' },
      ]);
    if (data.length > this.config.media.maxBytes)
      throw new ApiException('payload_too_large', 'The photo is too large.');
    const type = sniffPhotoType(data);
    if (type === undefined || type !== declaredType)
      throw new ApiException(
        'unsupported_media_type',
        `Photos must be ${PHOTO_TYPES.join(', ')} and the file must match its content type.`,
      );

    // the product must exist (and belong to this business) before anything is stored
    await this.db.withBusiness(auth.businessId, (trx) => this.productRow(trx, productId));

    const hash = createHash('sha256').update(data).digest('hex').slice(0, 32);
    const key = `${auth.businessId}/products/${productId}/${hash}.${PHOTO_EXTENSION[type]}`;
    await this.storage.put(key, data, type);

    let previous: string | null;
    try {
      previous = await this.db.withBusiness(auth.businessId, async (trx) => {
        const row = await trx
          .selectFrom('product')
          .select('photo_key')
          .where('id', '=', productId)
          .forUpdate()
          .executeTakeFirst();
        if (row === undefined) throw new ApiException('not_found', 'Product not found.');
        await trx
          .updateTable('product')
          .set({ photo_key: key, photo_url: null })
          .where('id', '=', productId)
          .execute();
        return row.photo_key;
      });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
    if (previous !== null && previous !== key)
      await this.storage.delete(previous).catch(() => undefined);
    return { path: photoPath(productId), bytes: data.length, contentType: type };
  }

  async getPhoto(auth: AuthContext, productId: string): Promise<PhotoFile> {
    const row = await this.db.withBusiness(auth.businessId, (trx) =>
      this.productRow(trx, productId),
    );
    if (row.photo_key !== null) {
      // the key comes from the row (tenant-scoped by RLS), never from the request
      const stored = await this.storage.get(row.photo_key);
      if (stored === undefined) throw new ApiException('not_found', 'This product has no photo.');
      return {
        data: stored.data,
        contentType: stored.contentType,
        etag: `"${row.photo_key.slice(row.photo_key.lastIndexOf('/') + 1).replace(/\.\w+$/, '')}"`,
      };
    }
    const legacy = row.photo_url === null ? undefined : decodeDataUrl(row.photo_url);
    if (legacy === undefined) throw new ApiException('not_found', 'This product has no photo.');
    return {
      data: legacy.data,
      contentType: legacy.type,
      etag: `"${createHash('sha256').update(legacy.data).digest('hex').slice(0, 32)}"`,
    };
  }

  async removePhoto(auth: AuthContext, productId: string): Promise<void> {
    const previous = await this.db.withBusiness(auth.businessId, async (trx) => {
      const row = await trx
        .selectFrom('product')
        .select('photo_key')
        .where('id', '=', productId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) throw new ApiException('not_found', 'Product not found.');
      await trx
        .updateTable('product')
        .set({ photo_key: null, photo_url: null })
        .where('id', '=', productId)
        .execute();
      return row.photo_key;
    });
    if (previous !== null) await this.storage.delete(previous).catch(() => undefined);
  }
}

const photoPath = (productId: string): string => `/products/${productId}/photo`;

interface ProductRow {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  reorder_level: string | number | null;
  is_favourite: boolean;
  photo_key: string | null;
  photo_url: string | null;
  archived_at: Date | string | null;
  updated_at: Date | string;
  category_id: string | null;
  category_name: string | null;
}

function toView(r: ProductRow, units: UnitView[]): ProductView {
  const deletedAt = iso(r.archived_at);
  return {
    id: r.id,
    name: r.name,
    categoryId: r.category_id,
    category: r.category_name ?? '',
    ...(r.sku === null ? {} : { sku: r.sku }),
    ...(r.barcode === null ? {} : { barcode: r.barcode }),
    reorderLevelBase: decimalText(r.reorder_level),
    isFavourite: r.is_favourite,
    photo: r.photo_key !== null || r.photo_url !== null ? { path: photoPath(r.id) } : null,
    ...(deletedAt === undefined ? {} : { deletedAt }),
    updatedAt: iso(r.updated_at) ?? new Date(0).toISOString(),
    units,
  };
}
