import { Global, Module, type DynamicModule } from '@nestjs/common';
import { AuthModule } from './modules/auth/auth.module.js';
import { CatalogueModule } from './modules/catalogue/catalogue.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { TenancyModule } from './modules/tenancy/tenancy.module.js';
import { CLOCK, systemClock, type Clock } from './platform/clock.js';
import { APP_CONFIG, type AppConfig } from './platform/config/config.js';
import { Database } from './platform/database/database.js';
import { HealthController } from './platform/health/health.controller.js';
import { ReadinessService } from './platform/health/readiness.service.js';

@Global()
@Module({})
class PlatformModule {
  static forRoot(config: AppConfig, clock: Clock): DynamicModule {
    return {
      module: PlatformModule,
      providers: [
        { provide: APP_CONFIG, useValue: Object.freeze({ ...config }) },
        { provide: CLOCK, useValue: clock },
        Database,
      ],
      exports: [APP_CONFIG, CLOCK, Database],
    };
  }
}

@Module({ controllers: [HealthController], providers: [ReadinessService] })
class HealthModule {}

/**
 * Root module. Business modules (auth, tenancy, catalogue, ...) are added here as they are built;
 * they may depend on PlatformModule, never the other way around (see docs/engineering/ARCHITECTURE.md).
 */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig, clock: Clock = systemClock): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config, clock),
        HealthModule,
        AuthModule,
        TenancyModule,
        InventoryModule,
        CatalogueModule,
      ],
    };
  }
}
