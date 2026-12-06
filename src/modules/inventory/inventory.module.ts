import { Module } from '@nestjs/common';
import {
  CatalogueController,
  ProductsController,
  ReportsController,
  SuppliersController,
  SyncController,
} from './inventory.controller.js';
import { InventoryService } from './inventory.service.js';

/**
 * The PWA's offline-first sync API: event ingestion and projection (FEFO), snapshot pulls,
 * conflicts, catalogue/supplier mutations, alerts, reports and CSV exports.
 */
@Module({
  controllers: [
    SyncController,
    ProductsController,
    SuppliersController,
    CatalogueController,
    ReportsController,
  ],
  providers: [InventoryService],
  exports: [InventoryService],
})
export class InventoryModule {}
