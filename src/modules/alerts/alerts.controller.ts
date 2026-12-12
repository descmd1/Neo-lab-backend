import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBody, ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { Authenticated, CurrentAuth } from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import type { Alert } from '../inventory/domain/contract.js';
import { parseOrThrow } from '../inventory/schemas.js';
import {
  alertListQuerySchema,
  alertPatchSchema,
  pushSubscriptionSchema,
} from './alerts.schemas.js';
import { AlertsService } from './alerts.service.js';
import {
  PushSubscriptionsService,
  type PushSubscriptionView,
} from './push-subscriptions.service.js';

const OBJECT_BODY = { schema: { type: 'object', additionalProperties: true } } as const;

// tagged 'reports' and keeping the operationId below so the existing GET /alerts entry in the
// OpenAPI document and the generated client does not change name
@ApiTags('reports')
@Controller('alerts')
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  @Authenticated()
  @ApiOperation({
    operationId: 'ReportsController_alerts',
    summary: 'Low-stock and near-expiry alerts',
    description:
      "The alerts stored for the business, each with the caller's own status: open, read or dismissed. This call only reads: " +
      'the scheduled worker works the alerts out from the current stock and batches (never from a figure the client sends), ' +
      'so the list is as fresh as the last worker pass (ALERTS_INTERVAL_SECONDS, default 5 minutes). ' +
      "Low stock: quantity on hand strictly below the product's reorder level (exactly at it is not an alert). Near expiry: a batch with stock " +
      "that expires within 3 days counted in the business's time zone (day 3 is included, day 4 is not; " +
      'a batch past its date stays listed as expired while it holds stock). Alerts dismissed by the caller ' +
      'are left out unless includeDismissed=true. Carries no cost, margin or value, for any role.',
  })
  @ApiOkResponse({ description: 'Alert[]' })
  @ApiErrors(400)
  list(@CurrentAuth() auth: AuthContext, @Query() query: unknown): Promise<Alert[]> {
    const q = parseOrThrow(alertListQuerySchema, query);
    return this.alerts.list(auth, q.includeDismissed === 'true');
  }

  @Patch(':id')
  @Authenticated()
  @ApiOperation({
    summary: 'Mark an alert read or dismissed (for the caller only)',
    description:
      "Changes only the caller's own status of the alert; other users still see it as it was. Repeating a " +
      'request is accepted and changes nothing. A dismissed alert cannot be marked read (409). Alerts are ' +
      'never deleted; an alert whose condition has cleared stops being listed and its history is kept.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiOkResponse({ description: 'Alert' })
  @ApiErrors(400, 404, 409)
  patch(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ): Promise<Alert> {
    const { status } = parseOrThrow(alertPatchSchema, body);
    return this.alerts.setStatus(auth, id, status);
  }
}

@ApiTags('alerts')
@Controller('push/subscriptions')
export class PushSubscriptionsController {
  constructor(private readonly subscriptions: PushSubscriptionsService) {}

  @Post()
  @Authenticated()
  @ApiOperation({
    summary: "Register this browser's web push subscription",
    description:
      "Send the browser's PushSubscription (endpoint and keys). Registering the same endpoint again updates it " +
      'and re-activates it; it never creates a duplicate. The subscription belongs to the signed-in user. ' +
      'The endpoint and keys are never returned. Whether pushes are actually delivered depends on the ' +
      'server having a push provider set up; registration works either way.',
  })
  @ApiBody(OBJECT_BODY)
  @ApiResponse({ status: 201, description: 'PushSubscriptionView (id, status, timestamps)' })
  @ApiErrors(400)
  register(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<PushSubscriptionView> {
    return this.subscriptions.register(auth, parseOrThrow(pushSubscriptionSchema, body));
  }

  @Delete(':id')
  @Authenticated()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Revoke one of your own push subscriptions',
    description:
      "Stops pushes to that browser. Another user's or another business's subscription is a 404. Repeating it is accepted.",
  })
  @ApiResponse({ status: 204, description: 'Revoked' })
  @ApiErrors(400, 404)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.subscriptions.revoke(auth, id);
  }
}
