import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiErrors } from '../../platform/http/api-errors.js';
import { CurrentAuth, RequirePermission } from '../auth/access.decorators.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditLogService } from './audit-log.service.js';
import { AuditPageDto, ListAuditQueryDto } from './dto/audit-log.dto.js';

@ApiTags('audit')
@Controller('audit')
export class AuditLogController {
  constructor(private readonly auditLog: AuditLogService) {}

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
