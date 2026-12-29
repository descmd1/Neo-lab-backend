import { AuditLogController } from './audit-log.controller.js';
import { GoogleAuthController } from './google-auth.controller.js';
import { GoogleAuthService } from './google-auth.service.js';
import { AuditLogService } from './audit-log.service.js';
import { DeviceRecordRetention } from './device-record-retention.js';
import { DeviceRecordService } from './device-record.service.js';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { InviteService } from './invite.service.js';
import { OnboardingService } from './onboarding.service.js';
import { ProfileService } from './profile.service.js';
import { RegistrationInviteService } from './registration-invite.service.js';
import { StaffService } from './staff.service.js';
import {
  InviteController,
  MeController,
  OnboardingController,
  StaffController,
} from './tenancy.controller.js';

/** Businesses and the people in them: sign-up, staff invites, staff management, `/me`. */
@Module({
  imports: [AuthModule],
  controllers: [
    OnboardingController,
    MeController,
    InviteController,
    StaffController,
    AuditLogController,
    GoogleAuthController,
  ],
  providers: [
    GoogleAuthService,
    AuditLogService,
    DeviceRecordService,
    DeviceRecordRetention,
    OnboardingService,
    InviteService,
    StaffService,
    ProfileService,
    RegistrationInviteService,
  ],
})
export class TenancyModule {}
