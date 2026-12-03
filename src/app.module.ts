import { Global, Module, type DynamicModule } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from './platform/config/config.js';
import { Database } from './platform/database/database.js';
import { HealthController } from './platform/health/health.controller.js';
import { ReadinessService } from './platform/health/readiness.service.js';

@Global()
@Module({})
class PlatformModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: PlatformModule,
      providers: [{ provide: APP_CONFIG, useValue: Object.freeze({ ...config }) }, Database],
      exports: [APP_CONFIG, Database],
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
  static forRoot(config: AppConfig): DynamicModule {
    return { module: AppModule, imports: [PlatformModule.forRoot(config), HealthModule] };
  }
}
