import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import {
  ApiBody,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ApiErrors } from '../../platform/http/api-errors.js';
import {
  AuditDenied,
  Authenticated,
  CurrentAuth,
  RequirePermission,
} from '../auth/access.decorators.js';
import { parseOrThrow } from '../inventory/schemas.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditLogService } from './audit-log.service.js';
import { deviceRecordSchema } from './device-record.schema.js';
import { DeviceRecordService, type DeviceRecordDetail } from './device-record.service.js';
import { AuditPageDto, ListAuditQueryDto } from './dto/audit-log.dto.js';

@ApiTags('audit')
@Controller('audit')
export class AuditLogController {
  constructor(
    private readonly auditLog: AuditLogService,
    private readonly deviceRecords: DeviceRecordService,
  ) {}

  @Post('device-records')
  @HttpCode(204)
  @Authenticated()
  @ApiOperation({
    summary: "Record a phone's unsent changes that were thrown away",
    description:
      'Body DeviceAuditRecord. The signed-in user must be `byUserId` and `businessId` their business; ' +
      "only an owner or manager may record someone else's changes (`ofUserId`). At most 500 items and " +
      '128 KiB; `kind` is a known change type, `id` a UUID, `productName` is dropped when the server ' +
      'knows the product and otherwise stored cut to 80 characters. The audit log keeps a summary; the items are kept ' +
      '90 days. Once per record id: the same id with other content is 409 `idempotency_conflict`. ' +
      'Limited per user and per device per 24 hours (429).',
  })
  @ApiBody({ schema: { type: 'object', additionalProperties: true } })
  @ApiNoContentResponse()
  @ApiErrors(400, 403, 409, 413, 429)
  record(@CurrentAuth() auth: AuthContext, @Body() body: unknown): Promise<void> {
    return this.deviceRecords.record(auth, parseOrThrow(deviceRecordSchema, body));
  }

  @Get('device-records/:recordId')
  @RequirePermission('report.view')
  @AuditDenied({
    action: 'device.discard_details_denied',
    resourceType: 'device_record',
    resourceParam: 'recordId',
  })
  @ApiOperation({
    summary: 'The items of one record of discarded changes (owner and manager)',
    description:
      'Available for 90 days after the record was received, then 404. Every successful read and ' +
      'every refused one is written to the audit log.',
  })
  @ApiOkResponse({
    description:
      '{ recordId, receivedAt, expiresAt, actor, affected, deviceId, counts, items: { kind, id, ' +
      'productId?, currentName?, productName?, quantity?, unitId?, unitName?, occurredAt? }[] }',
  })
  @ApiErrors(400, 401, 403, 404)
  discardDetails(
    @CurrentAuth() auth: AuthContext,
    @Param('recordId', new ParseUUIDPipe()) recordId: string,
  ): Promise<DeviceRecordDetail> {
    return this.deviceRecords.read(auth, recordId);
  }

  @Get()
  @RequirePermission('report.view')
  @ApiOperation({
    summary: "The business's audit log, newest first (owner and admin)",
    description:
      'Who did what and when: sign-ins (and failed attempts on known accounts), sign-outs, ' +
      'password changes, staff and role changes, product, unit, supplier and purchase-order changes, ' +
      'count reviews, expired-stock approvals, sync decisions and exports, including refused ' +
      'attempts. Details hold ids, field names, counts and reasons only. Filter with `category`.',
  })
  @ApiOkResponse({ type: AuditPageDto })
  @ApiErrors(400, 401, 403)
  list(@CurrentAuth() auth: AuthContext, @Query() q: ListAuditQueryDto): Promise<AuditPageDto> {
    return this.auditLog.list(auth, q);
  }
}
