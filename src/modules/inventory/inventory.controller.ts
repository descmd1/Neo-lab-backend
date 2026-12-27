import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiQuery,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { ApiException } from '../../platform/http/errors.js';
import {
  AuditDenied,
  Authenticated,
  CurrentAuth,
  RequirePermission,
} from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import type {
  Batch,
  BulkCreateResult,
  CatalogueTemplate,
  Conflict,
  CostHistoryPoint,
  CountReview,
  CountVarianceLine,
  ExpiredStockApproval,
  PullResponse,
  PushEventsResponse,
  StockLevel,
  StockMovement,
} from './domain/contract.js';
import { COUNT_REVIEW_STALE_AFTER_HOURS } from './domain/count-review.js';
import { catalogueTemplates } from './domain/templates.js';
import { InventoryService } from './inventory.service.js';
import {
  conflictListQuerySchema,
  conflictResolutionSchema,
  countConfirmSchema,
  countReturnSchema,
  countReviewListQuerySchema,
  countReviewRequestSchema,
  pullQuerySchema,
  costHistoryQuerySchema,
  parseOrThrow,
  productBulkSchema,
  productCreateSchema,
  movementsQuerySchema,
  productPatchSchema,
  purchaseOrderSchema,
  pushEventsSchema,
  supplierSchema,
  unitsSchema,
  expiredApprovalSchema,
} from './schemas.js';

const OBJECT_BODY = { schema: { type: 'object', additionalProperties: true } } as const;
const ARRAY_BODY = { schema: { type: 'array', items: { type: 'object' } } } as const;
const IDEMPOTENCY = ApiHeader({
  name: 'Idempotency-Key',
  required: false,
  description: 'Client-generated id of this change. Sending it again does nothing.',
});

@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(private readonly inventory: InventoryService) {}

  @Post('events')
  @HttpCode(200)
  @Authenticated()
  @ApiOperation({
    summary: 'Push stock events recorded on a device',
    description:
      'Idempotent by event id: the same event again is returned in `duplicates`, never an error. ' +
      'The same id with different content is refused as `idempotency_conflict` (the original is kept and the attempt is audited). ' +
      'Each event is checked on its own; an invalid or forbidden one is returned in `rejected` ' +
      'and the rest are still stored. The user, device and business come from the session. ' +
      'The server assigns each stored event a per-business `seq` (ingestion order, used by cursors). ' +
      'Stock is replayed in business-time order `(occurredAt, id)`, not `seq`; a `sale_void` is replayed ' +
      'after the sale it reverses even if its own time is earlier. An event dated before a count of the same ' +
      'product that was stored earlier is applied and flagged `out_of_order`. Events are never changed.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: '{ accepted, duplicates, rejected }' })
  @ApiErrors(400)
  push(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<PushEventsResponse> {
    const req = parseOrThrow(pushEventsSchema, body);
    return this.inventory.pushEvents(auth, req.events);
  }

  @Get('pull')
  @Authenticated()
  @ApiOperation({
    summary:
      'Snapshot, or only what changed since an earlier pull, of products, stock, batches, conflicts, suppliers and users',
    description:
      'Without `since` the response is the full snapshot (`full: true`). Send the `changeCursor` of an ' +
      'earlier response as `since` to get only products (with units), suppliers, purchase orders and flags ' +
      'that changed after it (`full: false`); stock, batches and users are always complete. Archived ' +
      'products arrive with `deletedAt`. Cost fields are removed for roles without cost.view.',
  })
  @ApiQuery({ name: 'since', required: false, description: 'changeCursor of an earlier pull' })
  @ApiOkResponse({ description: 'PullResponse' })
  @ApiErrors(400)
  pull(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<PullResponse> {
    const { since } = parseOrThrow(pullQuerySchema, query);
    return this.inventory.pull(auth, since === undefined ? undefined : BigInt(since));
  }

  @Get('conflicts')
  @Authenticated()
  @ApiOperation({ summary: 'The flags raised by sync, newest first' })
  @ApiQuery({ name: 'status', required: false, enum: ['open', 'resolved'] })
  @ApiOkResponse({ description: 'Conflict[]' })
  @ApiErrors(400)
  conflicts(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<Conflict[]> {
    return this.inventory.listConflicts(auth, parseOrThrow(conflictListQuerySchema, query).status);
  }

  @Post('conflicts/:id/resolve')
  @HttpCode(200)
  @RequirePermission('stock.adjust')
  @ApiOperation({ summary: 'Resolve a sync conflict (accept, set stock, or undo the sale)' })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'The resolved conflict' })
  @ApiErrors(400, 404, 422)
  resolve(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<Conflict> {
    return this.inventory.resolveConflict(auth, id, parseOrThrow(conflictResolutionSchema, body));
  }
}

@ApiTags('catalogue')
@Controller('products')
export class ProductsController {
  constructor(private readonly inventory: InventoryService) {}

  @Post()
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @IDEMPOTENCY
  @ApiOperation({ summary: 'Create a product with its units (client-generated id)' })
  @ApiBody(OBJECT_BODY)
  @ApiNoContentResponse({ description: 'Created (or already existed).' })
  @ApiErrors(400, 409, 422)
  async create(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
  ): Promise<void> {
    const input = parseOrThrow(productCreateSchema, body);
    const raw = body as { productId?: unknown };
    const id = input.id ?? (typeof raw.productId === 'string' ? raw.productId : undefined);
    if (id === undefined) parseOrThrow(productCreateSchema.required({ id: true }), body);
    await this.inventory.createProduct(auth, key, { ...input, id: id ?? '' });
  }

  @Post('bulk')
  @HttpCode(200)
  @RequirePermission('catalogue.write')
  @ApiOperation({
    summary: 'Create several products with their units in one request',
    description:
      'Body { products } with 1 to 100 products, each with client-generated product and unit ids. ' +
      'Invalid input is refused as a whole (400, nothing created). A product whose name, SKU or barcode ' +
      'is already taken is left out and listed in `rejected`; the others are created. Sending the same ids ' +
      'again changes nothing and lists them in `created`.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({
    description: '{ created: id[], rejected: { id, code, message, existingProductId? }[] }',
  })
  @ApiErrors(400, 409, 422)
  createMany(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<BulkCreateResult> {
    return this.inventory.createProducts(auth, parseOrThrow(productBulkSchema, body));
  }

  @Patch(':id')
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @IDEMPOTENCY
  @ApiOperation({ summary: 'Edit product fields' })
  @ApiBody(OBJECT_BODY)
  @ApiNoContentResponse({ description: 'Updated.' })
  @ApiErrors(400, 404, 409)
  async update(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<void> {
    await this.inventory.updateProduct(auth, key, id, parseOrThrow(productPatchSchema, body));
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('record.archive')
  @IDEMPOTENCY
  @ApiOperation({ summary: 'Delete (archive) a product; its history is kept' })
  @ApiNoContentResponse({ description: 'Archived.' })
  @ApiErrors(400, 404, 409)
  async remove(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.inventory.deleteProduct(auth, key, id);
  }

  @Put(':id/units')
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @IDEMPOTENCY
  @ApiOperation({ summary: 'Replace the units of a product' })
  @ApiBody(ARRAY_BODY)
  @ApiNoContentResponse({ description: 'Replaced.' })
  @ApiErrors(400, 404, 409)
  async units(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<void> {
    await this.inventory.replaceProductUnits(auth, key, id, parseOrThrow(unitsSchema, body));
  }
}

@ApiTags('inventory')
@Controller('stock')
export class StockController {
  constructor(private readonly inventory: InventoryService) {}

  @Get()
  @Authenticated()
  @ApiOperation({ summary: 'Stock of every product, replayed from the events' })
  @ApiOkResponse({
    description: 'StockLevel[] (value and cost removed for roles without cost.view)',
  })
  list(@CurrentAuth() auth: AuthContext): Promise<StockLevel[]> {
    return this.inventory.stock(auth);
  }

  // ---------- stock count review (DEF-028, D-067) ----------

  @Post('counts')
  @HttpCode(200)
  @RequirePermission('count.request_review')
  @IDEMPOTENCY
  @ApiOperation({
    summary: 'Send a finished count for an Owner or Manager to confirm',
    description:
      'The counter is the signed-in person: a `countedByUserId` naming anyone else is refused (403 `user_mismatch`), ' +
      "and a `businessId` other than the session's (403 `wrong_business`). Quantities are exact decimal strings " +
      '(at most 6 decimal places). At most 1,000 lines (counted products) per count. Idempotent by count id: the ' +
      'same count again returns the stored review; the same ' +
      'id with different content is refused (409 `idempotency_conflict`) and the original kept. Stock is not changed.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'CountReview' })
  @ApiErrors(400, 403, 409, 422)
  submitCount(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<CountReview> {
    return this.inventory.submitCountReview(auth, parseOrThrow(countReviewRequestSchema, body));
  }

  @Get('counts')
  @Authenticated()
  @ApiOperation({
    summary: 'Counts sent for review',
    description:
      "Owners and Managers: the business's counts. Attendants: their own only. A count awaiting confirmation " +
      "carries `stale`, `staleReasons` and each line's `changesSinceCount`, computed now by the server; " +
      `\`staleThresholdHours\` is the server's central setting (${String(COUNT_REVIEW_STALE_AFTER_HOURS)} hours).`,
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['awaiting_confirmation', 'confirmed', 'returned'],
  })
  @ApiOkResponse({ description: 'CountReview[]' })
  @ApiErrors(400)
  listCounts(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<CountReview[]> {
    return this.inventory.listCountReviews(
      auth,
      parseOrThrow(countReviewListQuerySchema, query).status,
    );
  }

  @Get('counts/:id')
  @Authenticated()
  @ApiOperation({
    summary: 'One count sent for review',
    description:
      'Visible to the person who counted it and to Owners and Managers of the business. Anyone else gets 404.',
  })
  @ApiOkResponse({ description: 'CountReview' })
  @ApiErrors(400, 404)
  getCount(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CountReview> {
    return this.inventory.getCountReview(auth, id);
  }

  @Post('counts/:id/confirm')
  @HttpCode(200)
  @RequirePermission('count.submit')
  @AuditDenied({
    action: 'count.review_confirm_denied',
    resourceType: 'count_review',
    resourceParam: 'id',
  })
  @IDEMPOTENCY
  @ApiOperation({
    summary: 'Confirm a count: set stock to what was counted',
    description:
      'Posts one count event per line (author = the confirmer, `countedByUserId` = the counter, time = when the line ' +
      'was counted) with deterministic ids, so confirming again changes nothing and returns the review. A returned ' +
      'count cannot be confirmed (409). A stale count is refused with 409 `stale_count_unacknowledged` unless ' +
      '`acknowledgeChangesSinceCount` is true.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'CountReview' })
  @ApiErrors(400, 404, 409)
  confirmCount(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<CountReview> {
    return this.inventory.confirmCountReview(
      auth,
      id,
      parseOrThrow(countConfirmSchema, body ?? {}),
    );
  }

  @Post('counts/:id/return')
  @HttpCode(200)
  @RequirePermission('count.submit')
  @AuditDenied({
    action: 'count.review_return_denied',
    resourceType: 'count_review',
    resourceParam: 'id',
  })
  @ApiOperation({
    summary: 'Send a count back to the person who made it, with a reason',
    description: 'Stock is not changed. A confirmed count cannot be returned (409).',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'CountReview' })
  @ApiErrors(400, 404, 409)
  returnCount(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<CountReview> {
    return this.inventory.returnCountReview(auth, id, parseOrThrow(countReturnSchema, body).reason);
  }

  @Get('counts/:sessionId/variance')
  @RequirePermission('count.submit')
  @ApiOperation({
    summary: 'Variance of a stock-count session (Owners and Managers)',
    description:
      "For each count in the session: what the server replayed as on hand at that count's replay position " +
      '(occurredAt, id), the counted quantity and the variance. Quantities are exact decimal strings in base units. ' +
      '`reportedExpectedBase` is what the device said; it is recorded, never used. Expected stock and variance ' +
      'are not shown to Attendants (403).',
  })
  @ApiOkResponse({ description: 'CountVarianceLine[]' })
  @ApiErrors(400, 403, 404)
  countVariance(
    @CurrentAuth() auth: AuthContext,
    @Param('sessionId') sessionId: string,
  ): Promise<CountVarianceLine[]> {
    if (sessionId.length === 0 || sessionId.length > 100)
      throw new ApiException('bad_request', 'sessionId must be 1 to 100 characters.');
    return this.inventory.countVariance(auth, sessionId);
  }

  @Get(':productId/movements')
  @Authenticated()
  @ApiOperation({
    summary: 'Every stock movement of one product, in replay order',
    description:
      'Owner and Manager get the full history. An Attendant gets a restricted operational history: only sales, voids, ' +
      'deliveries and spoilage, without adjustments, counts or variance, without user, device, sequence, note or flag ' +
      'details, and without any cost. ' +
      'Deliveries, sales, voids, spoilage, adjustments and counts with the server-computed change, the FEFO batch ' +
      'allocations of each removal, and for a count the expected stock and variance at its replay position. ' +
      'Quantities are exact decimal strings in base units. Cost fields are removed for roles without cost.view. ' +
      'Without `limit` every movement is returned. With `limit` only the newest that many are, oldest first; ' +
      'send the first `eventId` received as `before` for the ones older than it.',
  })
  @ApiQuery({ name: 'limit', required: false, description: '1 to 500' })
  @ApiQuery({
    name: 'before',
    required: false,
    description: 'eventId of a movement of this product',
  })
  @ApiOkResponse({ description: 'StockMovement[]' })
  @ApiErrors(400, 404)
  movements(
    @CurrentAuth() auth: AuthContext,
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @Query() query: unknown,
  ): Promise<StockMovement[]> {
    return this.inventory.stockMovements(
      auth,
      productId,
      parseOrThrow(movementsQuerySchema, query),
    );
  }

  @Post(':productId/batches/:batchId/approve-expired')
  @HttpCode(200)
  @RequirePermission('stock.adjust')
  @ApiOperation({
    summary: 'Approve the sale of an expired batch (Owner and Manager only)',
    description:
      'Until a Manager or Owner approves it, a sale is never allocated from a batch whose expiry date has passed ' +
      "(in the business's time zone); the sale is still recorded and flagged `expired_stock`. The approval is " +
      'stored with the approving user and the quantity left, and writes an audit entry. It does not change the ' +
      'expiry date or any event. A sale dated more than 24 hours before the server received it is judged on the ' +
      'day it was received, so it cannot use a batch that had expired by then without this approval. ' +
      'Repeating it returns the existing approval. Spoilage, adjustments and counts ' +
      'can still remove expired stock without approval.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'ExpiredStockApproval' })
  @ApiErrors(400, 404, 409)
  approveExpired(
    @CurrentAuth() auth: AuthContext,
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @Param('batchId', new ParseUUIDPipe()) batchId: string,
    @Body() body: unknown,
  ): Promise<ExpiredStockApproval> {
    const { note } = parseOrThrow(expiredApprovalSchema, body ?? {});
    return this.inventory.approveExpired(auth, productId, batchId, note);
  }

  @Get(':productId/batches')
  @Authenticated()
  @ApiOperation({ summary: 'The batches of one product, first expiry first' })
  @ApiOkResponse({ description: 'Batch[] (cost removed for roles without cost.view)' })
  @ApiErrors(400, 404)
  batches(
    @CurrentAuth() auth: AuthContext,
    @Param('productId', new ParseUUIDPipe()) productId: string,
  ): Promise<Batch[]> {
    return this.inventory.stockBatches(auth, productId);
  }
}

@ApiTags('suppliers')
@Controller()
export class SuppliersController {
  constructor(private readonly inventory: InventoryService) {}

  @Get('suppliers/cost-history')
  @Authenticated()
  @ApiOperation({ summary: 'Cost per base unit of each delivery (empty without cost.view)' })
  @ApiOkResponse({ description: 'CostHistoryPoint[]' })
  costHistory(
    @CurrentAuth() auth: AuthContext,
    @Query() query: Record<string, string>,
  ): Promise<CostHistoryPoint[]> {
    const q = parseOrThrow(costHistoryQuerySchema, query);
    return this.inventory.costHistory(auth, q.productId, q.supplierId);
  }

  @Put('suppliers/:id')
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @IDEMPOTENCY
  @ApiOperation({ summary: 'Create or update a supplier' })
  @ApiBody(OBJECT_BODY)
  @ApiNoContentResponse({ description: 'Saved.' })
  @ApiErrors(400, 409)
  async supplier(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const s = parseOrThrow(supplierSchema, { ...(body as object), id });
    await this.inventory.upsertSupplier(auth, key, s);
  }

  @Put('purchase-orders/:id')
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @IDEMPOTENCY
  @ApiOperation({
    summary: 'Create or update a purchase order',
    description:
      'A new order is `draft` or `sent`. `draft` → `sent` → `received`; a draft or sent order can be ' +
      '`cancelled`; nothing goes back, and a received or cancelled order cannot be changed (409 with ' +
      '`details[0].rule` `invalid_status_transition`, `order_closed` or `supplier_fixed`). A sent or ' +
      'received order needs a line; each line names a product of the business and one of its units, ' +
      'once (400).',
  })
  @ApiBody(OBJECT_BODY)
  @ApiNoContentResponse({ description: 'Saved.' })
  @ApiErrors(400, 409, 422)
  async purchaseOrder(
    @CurrentAuth() auth: AuthContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const po = parseOrThrow(purchaseOrderSchema, { ...(body as object), id });
    await this.inventory.upsertPurchaseOrder(auth, key, po);
  }
}

@ApiTags('catalogue')
@Controller('catalogue')
export class CatalogueController {
  @Get('templates')
  @Authenticated()
  @ApiOperation({ summary: 'Preloaded afro-food products with their usual units' })
  @ApiOkResponse({ description: 'CatalogueTemplate[]' })
  templates(): CatalogueTemplate[] {
    return catalogueTemplates();
  }
}
