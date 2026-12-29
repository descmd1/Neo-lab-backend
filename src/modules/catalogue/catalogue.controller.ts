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
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply } from 'fastify';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { ApiException } from '../../platform/http/errors.js';
import { Authenticated, CurrentAuth, RequirePermission } from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import { parseOrThrow } from '../inventory/schemas.js';
import {
  bulkFromCatalogueSchema,
  catalogueQuerySchema,
  categoryCreateSchema,
  categoryRenameSchema,
  convertQuerySchema,
  productListQuerySchema,
} from './catalogue.schemas.js';
import {
  CatalogueService,
  type BulkResult,
  type CatalogueEntry,
  type CategoryView,
  type ConversionView,
  type ProductPage,
  type ProductView,
  type UnitView,
} from './catalogue.service.js';
import { PHOTO_TYPES } from './photo.js';

const OBJECT_BODY = { schema: { type: 'object', additionalProperties: true } } as const;
const PHOTO_BODY = { schema: { type: 'string', format: 'binary' } } as const;

@ApiTags('catalogue')
@Controller('products')
export class ProductCatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}

  @Get()
  @Authenticated()
  @ApiOperation({
    summary: 'List and search products',
    description:
      'Ordered by name (exact matches first when `q` is given). ' +
      '`q` matches name, SKU and barcode, ignoring letter case. Archived products are hidden unless ' +
      '`archived` is `include` or `only`. Page with `cursor` from the previous response. ' +
      'Quantities and factors (`reorderLevelBase`, `units[].factor`) are exact decimal strings, e.g. "0.25"; ' +
      'prices are integers in minor units. (The sync API keeps its older numeric contract.)',
  })
  @ApiOkResponse({ description: '{ items: Product[], nextCursor: string | null }' })
  @ApiErrors(400)
  list(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<ProductPage> {
    return this.catalogue.listProducts(auth, parseOrThrow(productListQuerySchema, query));
  }

  @Post('from-catalogue')
  @HttpCode(200)
  @RequirePermission('catalogue.write')
  @ApiOperation({
    summary: 'Add several products from the seeded catalogue in one request',
    description:
      'All or nothing. Each item carries a client-generated product `id`, so repeating the request ' +
      'changes nothing (`status: exists`). A product whose name is already in use is skipped with ' +
      '`status: duplicate_name`. `reorderLevelBase` is an exact decimal string (a JSON number is refused).',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({
    description: '{ results: { templateKey, id, status, unitIds, existingProductId? }[] }',
  })
  @ApiErrors(400, 409)
  async fromCatalogue(
    @CurrentAuth() auth: AuthContext,
    @Body() body: unknown,
  ): Promise<{ results: BulkResult[] }> {
    return {
      results: await this.catalogue.addFromCatalogue(
        auth,
        parseOrThrow(bulkFromCatalogueSchema, body),
      ),
    };
  }

  @Get(':id')
  @Authenticated()
  @ApiOperation({ summary: 'One product with its units (archived products stay readable)' })
  @ApiOkResponse({ description: 'Product with units' })
  @ApiErrors(400, 404)
  get(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<ProductView> {
    return this.catalogue.getProduct(auth, id);
  }

  @Post(':id/restore')
  @HttpCode(204)
  @RequirePermission('record.archive')
  @ApiOperation({ summary: 'Bring an archived product back' })
  @ApiNoContentResponse({ description: 'Restored (or was not archived).' })
  @ApiErrors(400, 404, 409)
  async restore(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.catalogue.restoreProduct(auth, id);
  }

  @Get(':id/units')
  @Authenticated()
  @ApiOperation({ summary: 'The active units of a product, smallest factor first' })
  @ApiOkResponse({ description: 'Unit[] (factor is an exact decimal string)' })
  @ApiErrors(400, 404)
  units(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<UnitView[]> {
    return this.catalogue.listUnits(auth, id);
  }

  @Get(':id/convert')
  @Authenticated()
  @ApiOperation({
    summary: 'Convert a quantity between two units of one product',
    description:
      'Exact decimal arithmetic (6 places, half-up). `from` and `to` are unit ids or names. Factors ' +
      'belong to the product: there is no conversion between different products.',
  })
  @ApiOkResponse({ description: 'Conversion' })
  @ApiErrors(400, 404)
  convert(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: unknown,
  ): Promise<ConversionView> {
    return this.catalogue.convert(auth, id, parseOrThrow(convertQuerySchema, query));
  }

  @Put(':id/photo')
  @HttpCode(200)
  @RequirePermission('catalogue.write')
  @ApiOperation({
    summary: 'Upload the product photo (the image itself as the request body)',
    description: 'JPEG, PNG or WebP, up to MEDIA_MAX_BYTES. The file content must match its type.',
  })
  @ApiConsumes(...PHOTO_TYPES)
  @ApiBody(PHOTO_BODY)
  @ApiOkResponse({ description: '{ path, bytes, contentType }' })
  @ApiErrors(400, 404, 413, 415, 503)
  async putPhoto(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: unknown,
  ): Promise<{ path: string; bytes: number; contentType: string }> {
    if (!Buffer.isBuffer(body))
      throw new ApiException(
        'unsupported_media_type',
        `Send the image as ${PHOTO_TYPES.join(', ')}.`,
      );
    const declared = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return this.catalogue.setPhoto(auth, id, body, declared);
  }

  @Get(':id/photo')
  @Authenticated()
  @ApiOperation({ summary: 'The product photo (needs the same bearer token as the API)' })
  @ApiProduces(...PHOTO_TYPES)
  @ApiOkResponse({ description: 'The image bytes' })
  @ApiErrors(400, 404, 503)
  async getPhoto(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<Buffer | undefined> {
    const photo = await this.catalogue.getPhoto(auth, id);
    void reply.header('ETag', photo.etag);
    // private: it is one business's data; no-cache: always revalidate, the ETag makes that cheap
    void reply.header('Cache-Control', 'private, no-cache');
    if (ifNoneMatch === photo.etag) {
      void reply.status(304);
      return undefined;
    }
    void reply.header('Content-Type', photo.contentType);
    return photo.data;
  }

  @Delete(':id/photo')
  @HttpCode(204)
  @RequirePermission('catalogue.write')
  @ApiOperation({ summary: 'Remove the product photo' })
  @ApiNoContentResponse({ description: 'Removed (or there was none).' })
  @ApiErrors(400, 404, 503)
  async removePhoto(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.catalogue.removePhoto(auth, id);
  }
}

@ApiTags('catalogue')
@Controller('catalogue')
export class SeedCatalogueController {
  constructor(private readonly catalogue: CatalogueService) {}

  @Get()
  @Authenticated()
  @ApiOperation({
    summary: 'The seeded afro-food catalogue, searchable, marking what the business already has',
  })
  @ApiOkResponse({ description: 'CatalogueTemplate[] with alreadyAdded' })
  @ApiErrors(400)
  list(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<CatalogueEntry[]> {
    return this.catalogue.catalogue(auth, parseOrThrow(catalogueQuerySchema, query));
  }
}

@ApiTags('catalogue')
@Controller('categories')
export class CategoriesController {
  constructor(private readonly catalogue: CatalogueService) {}

  @Get()
  @Authenticated()
  @ApiOperation({ summary: 'Product categories with the number of active products in each' })
  @ApiOkResponse({ description: 'Category[]' })
  list(@CurrentAuth() auth: AuthContext): Promise<CategoryView[]> {
    return this.catalogue.listCategories(auth);
  }

  @Post()
  @RequirePermission('catalogue.write')
  @ApiOperation({
    summary: 'Create a category (or get the one that already has this name)',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'Category' })
  @ApiErrors(400, 409)
  create(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<CategoryView> {
    return this.catalogue.createCategory(auth, parseOrThrow(categoryCreateSchema, body));
  }

  @Patch(':id')
  @RequirePermission('catalogue.write')
  @ApiOperation({ summary: 'Rename a category' })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'Category' })
  @ApiErrors(400, 404, 409)
  rename(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<CategoryView> {
    return this.catalogue.renameCategory(auth, id, parseOrThrow(categoryRenameSchema, body).name);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('record.archive')
  @ApiOperation({ summary: 'Delete a category that no product uses' })
  @ApiNoContentResponse({ description: 'Deleted.' })
  @ApiErrors(400, 404, 409)
  async remove(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.catalogue.deleteCategory(auth, id);
  }
}
