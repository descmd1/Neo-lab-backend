import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import {
  CatalogueController,
  ProductsController,
  StockController,
  SuppliersController,
  SyncController,
} from './inventory.controller.js';
import { StockEventCache } from './event-cache.js';
import { InventoryService } from './inventory.service.js';

/**
 * The PWA's offline-first sync API: event ingestion and projection (FEFO), snapshot pulls,
 * conflicts, catalogue/supplier mutations, alerts, reports and CSV exports.
 */
@Module({
  imports: [AuthModule],
  controllers: [
    SyncController,
    ProductsController,
    SuppliersController,
    CatalogueController,
    StockController,
  ],
  providers: [InventoryService, StockEventCache],
  exports: [InventoryService],
})
export class InventoryModule {}
