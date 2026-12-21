import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { AuthModule } from '../auth/auth.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import {
  CategoriesController,
  ProductCatalogueController,
  SeedCatalogueController,
} from './catalogue.controller.js';
import { CatalogueService } from './catalogue.service.js';
import { LocalDiskStorage } from './storage/local-disk-storage.js';
import { DisabledStorage, OBJECT_STORAGE, type ObjectStorage } from './storage/object-storage.js';

/**
 * Product catalogue reads and search, categories, bulk add from the seeded catalogue, unit
 * conversion and product photos. Product writes, units and the sync API stay in the inventory
 * module (the PWA contract); this module only adds what that contract does not have.
 */
@Module({
  imports: [InventoryModule, AuthModule],
  controllers: [ProductCatalogueController, SeedCatalogueController, CategoriesController],
  providers: [
    CatalogueService,
    {
      provide: OBJECT_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): ObjectStorage =>
        config.media.storage === 'local' && config.media.localDir !== undefined
          ? new LocalDiskStorage(config.media.localDir)
          : new DisabledStorage(),
    },
  ],
})
export class CatalogueModule {}
