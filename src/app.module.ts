import { Global, Module, type DynamicModule } from '@nestjs/common';
import { AlertsModule } from './modules/alerts/alerts.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { DisabledPush, PUSH_PORT, type PushPort } from './modules/alerts/push/push.port.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { CatalogueModule } from './modules/catalogue/catalogue.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { OperatorApiModule } from './modules/operator-api/operator-api.module.js';
import { TenancyModule } from './modules/tenancy/tenancy.module.js';
import { CLOCK, systemClock, type Clock } from './platform/clock.js';
import { APP_CONFIG, type AppConfig } from './platform/config/config.js';
import { Database } from './platform/database/database.js';
import { HealthController } from './platform/health/health.controller.js';
import { ReadinessService } from './platform/health/readiness.service.js';
import { DeviceRecordRetention } from './modules/tenancy/device-record-retention.js';

@Global()
@Module({})
class PlatformModule {
  static forRoot(
    config: AppConfig,
    clock: Clock,
    push: PushPort = new DisabledPush(),
  ): DynamicModule {
    return {
      module: PlatformModule,
      providers: [
        { provide: APP_CONFIG, useValue: Object.freeze({ ...config }) },
        { provide: CLOCK, useValue: clock },
        { provide: PUSH_PORT, useValue: push },
        Database,
      ],
      exports: [APP_CONFIG, CLOCK, PUSH_PORT, Database],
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
  static forRoot(config: AppConfig, clock: Clock = systemClock, push?: PushPort): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformModule.forRoot(config, clock, push),
        HealthModule,
        AuthModule,
        TenancyModule,
        OperatorApiModule,
        InventoryModule,
        CatalogueModule,
        AlertsModule,
        ReportsModule,
      ],
    };
  }
}

/** Root module of the worker process: no HTTP, only what the scheduled alerts job needs. */
@Module({})
export class WorkerModule {
  static forRoot(config: AppConfig, clock: Clock = systemClock, push?: PushPort): DynamicModule {
    return {
      module: WorkerModule,
      imports: [PlatformModule.forRoot(config, clock, push), AlertsModule],
      providers: [DeviceRecordRetention],
    };
  }
}
