import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { AuditService } from '../auth/audit.service.js';
import { toSessionResponse } from '../auth/dto/session.dto.js';
import { assertPasswordPolicy, PasswordService } from '../auth/password.service.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import { SessionService } from '../auth/session.service.js';
import type { RegisterDto, RegisterResponseDto } from './dto/tenancy.dto.js';
import { RegistrationInviteService } from './registration-invite.service.js';

/**
 * Business sign-up: creates the business, its single Owner and the first session in one transaction.
 * Open sign-up (D-073, amending D-039/D-042): no registration code is needed. A code that IS given
 * is still checked (it must match the email) and spent with the sign-up, so codes already issued by
 * a platform operator keep working and can be used to track onboarding.
 */
@Injectable()
export class OnboardingService {
  constructor(
    private readonly db: Database,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly rate: RateLimitService,
    private readonly registrations: RegistrationInviteService,
  ) {}

  async register(dto: RegisterDto, ip: string): Promise<RegisterResponseDto> {
    this.rate.hitIp('register', ip);
    const code = dto.registrationCode?.trim() ?? '';
    const registration = code === '' ? undefined : await this.registrations.check(code, dto.email);
    assertPasswordPolicy('password', dto.password, [
      dto.email,
      dto.email.split('@')[0] ?? '',
      dto.ownerName,
      dto.businessName,
    ]);
    // friendly early answer; the unique index on login_identity is what actually guarantees it
    if ((await this.db.resolveLogin(dto.email)) !== undefined) {
      throw new ApiException('conflict', 'An account with this email address already exists.');
    }
    const passwordHash = await this.passwords.hash(dto.password);

    // The id is chosen here so the whole sign-up runs inside that business's own tenant scope:
    // row-level security applies to the inserts exactly as it does to every later request.
    const businessId = randomUUID();
    return this.db.withBusiness(businessId, async (trx) => {
      const business = await trx
        .insertInto('business')
        .values({
          id: businessId,
          name: dto.businessName,
          currency: dto.currency,
          timezone: dto.timezone,
        })
        .returning(['id', 'name', 'currency', 'timezone'])
        .executeTakeFirstOrThrow();
      if (registration !== undefined) {
        await this.registrations.consume(trx, registration.id, businessId);
      }
      const owner = await trx
        .insertInto('app_user')
        .values({
          business_id: businessId,
          role: 'owner',
          display_name: dto.ownerName,
          email: dto.email,
          password_hash: passwordHash,
        })
        .returning(['id', 'display_name', 'role'])
        .executeTakeFirstOrThrow();
      const issued = await this.sessions.start(trx, {
        businessId,
        userId: owner.id,
        deviceId: dto.deviceId,
        deviceLabel: dto.deviceLabel,
      });
      await this.audit.record(trx, {
        businessId,
        actorUserId: owner.id,
        targetUserId: owner.id,
        action: 'business.registered',
        outcome: 'success',
        metadata: {
          currency: business.currency,
          registrationInviteId: registration?.id ?? null,
          openSignUp: registration === undefined,
        },
      });
      return {
        ...toSessionResponse(issued, {
          id: owner.id,
          displayName: owner.display_name,
          role: owner.role,
        }),
        business,
      };
    });
  }
}
