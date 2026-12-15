import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RegistrationInviteService } from '../tenancy/registration-invite.service.js';
import { OperatorApiController } from './operator-api.controller.js';
import { OperatorApiService } from './operator-api.service.js';

/** Platform Operator administration over HTTP (registration invitations). */
@Module({
  imports: [AuthModule],
  controllers: [OperatorApiController],
  providers: [OperatorApiService, RegistrationInviteService],
})
export class OperatorApiModule {}
