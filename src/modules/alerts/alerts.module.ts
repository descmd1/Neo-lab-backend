import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { AlertsController, PushSubscriptionsController } from './alerts.controller.js';
import { AlertsJob } from './alerts.job.js';
import { AlertsService } from './alerts.service.js';
import { PushDeliveryService } from './push-delivery.service.js';
import { PushSubscriptionsService } from './push-subscriptions.service.js';

/**
 * Alerts engine and web push (BE-18). Read-side over inventory: it evaluates the replayed stock
 * state through InventoryService and writes only its own tables, never a stock event. The PUSH_PORT
 * provider comes from the platform module.
 */
@Module({
  imports: [AuthModule, InventoryModule],
  controllers: [AlertsController, PushSubscriptionsController],
  providers: [AlertsService, PushSubscriptionsService, PushDeliveryService, AlertsJob],
  exports: [AlertsJob],
})
export class AlertsModule {}
