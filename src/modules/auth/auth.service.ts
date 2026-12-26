import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from './auth-context.js';
import { AuditService } from './audit.service.js';
import { hashCode, parseCode } from './codes.js';
import type { ChangePasswordDto, LoginDto, ResetPasswordDto } from './dto/auth.dto.js';
import {
  toRefreshResponse,
  toSessionResponse,
  type RefreshResponseDto,
  type SessionResponseDto,
} from './dto/session.dto.js';
import { normalizeIdentifier } from './identifiers.js';
import { assertPasswordPolicy, PasswordService } from './password.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { authorizeResetCode } from './rbac/staff-policy.js';
import { SessionService } from './session.service.js';

type FailureReason = 'unknown_identifier' | 'bad_password';

/**
 * Credential flows: sign in, refresh, sign out, change password, reset password with a code.
 * Business sign-up and staff invitations live in the tenancy module; both use SessionService and
 * PasswordService from here.
 */
const temporaryPasswordReused = (): ApiException =>
  new ApiException('validation_failed', 'Choose a password different from the temporary one.', [
    {
      field: 'newPassword',
      rule: 'sameAsCurrent',
      message: 'Choose a password different from the temporary one.',
    },
  ]);

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly db: Database,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly rate: RateLimitService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async login(dto: LoginDto, ip: string): Promise<SessionResponseDto> {
    const identifier = normalizeIdentifier(dto.identifier);
    const subjectKey = hashCode(identifier);
    return this.rate.attempt('login', subjectKey, ip, () =>
      this.signIn(dto, identifier, subjectKey, ip),
    );
  }

  private async signIn(
    dto: LoginDto,
    identifier: string,
    subjectKey: string,
    ip: string,
  ): Promise<SessionResponseDto> {
    // 1. find the business and user for this identifier (the SECURITY DEFINER lookup)
    const found = await this.db.resolveLogin(identifier);
    // 2. read the credentials through ordinary row-level security, scoped to that business
    const user =
      found === undefined
        ? undefined
        : await this.db.withBusiness(found.businessId, (trx) =>
            trx
              .selectFrom('app_user')
              .select(['id', 'business_id', 'role', 'display_name', 'password_hash', 'status'])
              .where('id', '=', found.userId)
              .executeTakeFirst(),
          );

    if (user === undefined) {
      // spend the same time as a real check so timing does not reveal whether the account exists
      await this.passwords.verifyAgainstDummy(dto.password);
      return this.fail('unknown_identifier', subjectKey, ip);
    }
    if (!(await this.passwords.verify(dto.password, user.password_hash))) {
      // the account is known, so the attempt is recorded in its business's audit log (no identifier
      // or password is stored; an unknown identifier has no business to record it in)
      await this.recordFailedSignIn(user.business_id, user.id, 'bad_password');
      return this.fail('bad_password', subjectKey, ip);
    }
    // the password is proven correct here, so telling the person why they cannot sign in is safe
    if (user.status !== 'active') {
      await this.recordFailedSignIn(user.business_id, user.id, 'deactivated');
      throw new ApiException('account_deactivated');
    }

    const upgradedHash = this.passwords.needsRehash(user.password_hash)
      ? await this.passwords.hash(dto.password)
      : undefined;
    const issued = await this.db.withBusiness(user.business_id, async (trx) => {
      if (upgradedHash !== undefined) {
        await trx
          .updateTable('app_user')
          .set({ password_hash: upgradedHash })
          .where('id', '=', user.id)
          .execute();
      }
      const session = await this.sessions.start(trx, {
        businessId: user.business_id,
        userId: user.id,
        deviceId: dto.deviceId,
        deviceLabel: dto.deviceLabel,
      });
      await this.audit.record(trx, {
        businessId: user.business_id,
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'auth.signed_in',
        outcome: 'success',
        metadata: { via: identifier.includes('@') ? 'email' : 'phone' },
      });
      return session;
    });
    this.rate.clearSignInFailures('login', subjectKey, ip);
    return toSessionResponse(issued, {
      id: user.id,
      displayName: user.display_name,
      role: user.role,
    });
  }

  async refresh(refreshToken: string, ip: string): Promise<RefreshResponseDto> {
    this.rate.hitIp('refresh', ip);
    return toRefreshResponse(await this.sessions.refresh(refreshToken));
  }

  async logout(refreshToken: string, ip: string): Promise<void> {
    this.rate.hitIp('logout', ip);
    await this.sessions.logout(refreshToken);
  }

  /** Changes the caller's own password and signs every other device out. */
  async changePassword(auth: AuthContext, dto: ChangePasswordDto): Promise<void> {
    await this.rate.attempt('password', auth.userId, '-', () =>
      this.applyPasswordChange(auth, dto),
    );
  }

  private async applyPasswordChange(auth: AuthContext, dto: ChangePasswordDto): Promise<void> {
    const user = await this.db.withBusiness(auth.businessId, (trx) =>
      trx
        .selectFrom('app_user')
        .select(['password_hash', 'email', 'phone', 'display_name', 'must_change_password'])
        .where('id', '=', auth.userId)
        .executeTakeFirstOrThrow(),
    );
    if (!(await this.passwords.verify(dto.currentPassword, user.password_hash))) {
      this.rate.recordSignInFailure('password', auth.userId, '-');
      // 400, not 401: the session is valid, only the typed password is wrong (D-077). A 401 here makes
      // a client discard its session.
      throw new ApiException('validation_failed', 'The current password is not correct.', [
        {
          field: 'currentPassword',
          rule: 'incorrect',
          message: 'The current password is not correct.',
        },
      ]);
    }
    assertPasswordPolicy('newPassword', dto.newPassword, [
      user.email ?? '',
      user.phone ?? '',
      user.display_name,
    ]);
    // the current password was just verified, so comparing the two inputs is enough
    if (user.must_change_password && dto.newPassword === dto.currentPassword) {
      throw temporaryPasswordReused();
    }
    const hash = await this.passwords.hash(dto.newPassword);
    await this.db.withBusiness(auth.businessId, async (trx) => {
      await trx
        .updateTable('app_user')
        .set({ password_hash: hash, must_change_password: false })
        .where('id', '=', auth.userId)
        .execute();
      await this.sessions.revokeUserSessions(trx, auth.userId, 'password_changed', auth.sessionId);
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        targetUserId: auth.userId,
        action: 'password.changed',
        outcome: 'success',
      });
    });
    this.rate.clearSignInFailures('password', auth.userId, '-');
  }

  /** Sets a new password using a one-time code issued by an owner or manager (D-011). */
  async resetPassword(dto: ResetPasswordDto, ip: string): Promise<void> {
    this.rate.hitIp('reset', ip);
    const parsed = parseCode('rst', dto.code);
    if (parsed === undefined) throw new ApiException('invalid_code');

    await this.db.withBusiness(parsed.businessId, async (trx) => {
      const now = this.clock.now();
      const reset = await trx
        .selectFrom('password_reset')
        .select(['id', 'user_id', 'expires_at', 'used_at', 'created_by'])
        .where('token_hash', '=', parsed.hash)
        .forUpdate()
        .executeTakeFirst();
      if (reset === undefined) throw new ApiException('invalid_code');

      const user = await trx
        .selectFrom('app_user')
        .select([
          'id',
          'email',
          'phone',
          'display_name',
          'status',
          'role',
          'password_hash',
          'must_change_password',
        ])
        .where('id', '=', reset.user_id)
        .executeTakeFirstOrThrow();
      // asked first: deactivating spends the person's codes, and they are still told why (D-078)
      if (user.status !== 'active') throw new ApiException('account_deactivated');
      if (reset.used_at !== null) throw new ApiException('code_used');
      if (reset.expires_at <= now) throw new ApiException('code_expired');
      // a code is only as good as its issuer's authority NOW (operator recovery codes have no user issuer)
      if (reset.created_by !== null) {
        const issuer = await trx
          .selectFrom('app_user')
          .select(['id', 'role', 'status'])
          .where('id', '=', reset.created_by)
          .executeTakeFirst();
        if (
          issuer?.status !== 'active' ||
          !authorizeResetCode(issuer, { id: user.id, role: user.role }).allowed
        ) {
          throw new ApiException('invalid_code');
        }
      }
      assertPasswordPolicy('newPassword', dto.newPassword, [
        user.email ?? '',
        user.phone ?? '',
        user.display_name,
      ]);
      if (
        user.must_change_password &&
        (await this.passwords.verify(dto.newPassword, user.password_hash))
      ) {
        throw temporaryPasswordReused();
      }

      await trx
        .updateTable('app_user')
        .set({
          password_hash: await this.passwords.hash(dto.newPassword),
          must_change_password: false,
        })
        .where('id', '=', user.id)
        .execute();
      // this code and any other still-open code for the person are spent
      await trx
        .updateTable('password_reset')
        .set({ used_at: now })
        .where('user_id', '=', user.id)
        .where('used_at', 'is', null)
        .execute();
      // anyone holding an old session loses it: that is the point of a reset
      await this.sessions.revokeUserSessions(trx, user.id, 'password_reset');
      await this.audit.record(trx, {
        businessId: parsed.businessId,
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'password.reset_completed',
        outcome: 'success',
      });
    });
  }

  /** Never throws: a failed audit write must not change what the person is told. */
  private async recordFailedSignIn(
    businessId: string,
    userId: string,
    reason: 'bad_password' | 'deactivated',
  ): Promise<void> {
    try {
      await this.audit.recordStandalone({
        businessId,
        actorUserId: null,
        targetUserId: userId,
        action: 'auth.sign_in_failed',
        outcome: 'denied',
        metadata: { reason },
      });
    } catch {
      this.logger.warn('Could not record a failed sign-in in the audit log');
    }
  }

  private fail(reason: FailureReason, subjectKey: string, ip: string): never {
    this.rate.recordSignInFailure('login', subjectKey, ip);
    // no identifier in the log line: the reason is enough to investigate a spike
    this.logger.warn(`Sign-in failed: ${reason}`);
    throw new ApiException('invalid_credentials');
  }
}
