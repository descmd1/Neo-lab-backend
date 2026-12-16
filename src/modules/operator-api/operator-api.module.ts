import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RegistrationInviteService } from '../tenancy/registration-invite.service.js';
import { OperatorAuditService } from './operator-audit.service.js';
import { OperatorInvitesController, OperatorAuthController } from './operator-api.controller.js';
import { OperatorApiService } from './operator-api.service.js';
import { OperatorAuthService } from './operator-auth.service.js';

/** Platform Operator dashboard backend: sign-in (password + TOTP), sessions, registration invitations. */
@Module({
  imports: [AuthModule],
  controllers: [OperatorAuthController, OperatorInvitesController],
  providers: [
    OperatorAuthService,
    OperatorApiService,
    OperatorAuditService,
    RegistrationInviteService,
  ],
})
export class OperatorApiModule {}
