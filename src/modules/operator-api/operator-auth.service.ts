import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { hashCode } from '../auth/codes.js';
import { normalizeEmail } from '../auth/identifiers.js';
import {
  decryptSecret,
  encryptSecret,
  hashRecoveryCode,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  otpauthUri,
  type MfaKeys,
} from '../auth/operator-mfa.js';
import type { OperatorContext } from '../auth/operator-session.service.js';
import { OperatorSessionService } from '../auth/operator-session.service.js';
import { assertPasswordPolicy, PasswordService } from '../auth/password.service.js';
import { isOperatorTemporaryPassword } from '../auth/operator-temporary-password.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import type {
  OperatorEnrolmentConfirmedDto,
  OperatorLoginResponseDto,
  OperatorMeDto,
  OperatorMfaEnrolmentDto,
  OperatorMfaVerifyResponseDto,
  OperatorSessionDto,
} from './dto/operator-auth.dto.js';
import { OperatorAuditService, type OperatorWebAction } from './operator-audit.service.js';

/** Wrong MFA codes allowed on one session before it is ended. */
const MFA_SESSION_FAILURES = 5;

const NEXT: Record<
  'password_change' | 'mfa_enrolment' | 'mfa_required',
  OperatorLoginResponseDto['status']
> = {
  password_change: 'password_change_required',
  mfa_enrolment: 'mfa_enrolment_required',
  mfa_required: 'mfa_required',
};

/**
 * Platform Operator sign-in: email + password (Argon2id, the same PasswordService as business users),
 * then TOTP. A session is "active" only after MFA; see OperatorSessionService for the stages.
 * Brute force: the shared RateLimitService (per account+address, per account, per address; progressive
 * delays), plus a per-session cap on wrong MFA codes. Rate limits live in memory: one API instance only.
 */
@Injectable()
export class OperatorAuthService {
  private readonly logger = new Logger(OperatorAuthService.name);

  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly passwords: PasswordService,
    private readonly sessions: OperatorSessionService,
    private readonly rate: RateLimitService,
    private readonly audit: OperatorAuditService,
  ) {}

  private keys(): MfaKeys {
    const { mfaKey, mfaKeyPrevious } = this.config.auth.operator;
    if (mfaKey === undefined) {
      throw new ApiException(
        'service_unavailable',
        'Operator sign-in is not configured on this server.',
      );
    }
    return { current: mfaKey, previous: mfaKeyPrevious };
  }

  async login(
    dto: { email: string; password: string },
    ip: string,
  ): Promise<OperatorLoginResponseDto> {
    this.keys(); // refuse early when the encryption key is missing
    this.rate.hitIp('operator-login', ip);
    const email = normalizeEmail(dto.email);
    const subject = hashCode(email);
    return this.rate.attempt('operator-login', subject, ip, () =>
      this.signIn(dto, email, subject, ip),
    );
  }

  private async signIn(
    dto: { email: string; password: string },
    email: string,
    subject: string,
    ip: string,
  ): Promise<OperatorLoginResponseDto> {
    const found = await this.db.withBusiness(randomUUID(), (trx) =>
      trx
        .selectFrom('operator_credential as c')
        .innerJoin('operator_account as a', 'a.id', 'c.operator_id')
        .select([
          'c.operator_id',
          'c.password_hash',
          'c.must_change_password',
          'c.totp_enrolled_at',
          'a.status',
        ])
        .where('c.email', '=', email)
        .executeTakeFirst(),
    );
    if (found === undefined) {
      await this.passwords.verifyAgainstDummy(dto.password); // same time as a real check
      this.rate.recordSignInFailure('operator-login', subject, ip);
      throw new ApiException('invalid_credentials');
    }
    if (!(await this.passwords.verify(dto.password, found.password_hash))) {
      this.rate.recordSignInFailure('operator-login', subject, ip);
      await this.refusal(found.operator_id, 'operator.session_login_refused', 'bad_password');
      throw new ApiException('invalid_credentials');
    }
    if (found.status !== 'active') {
      await this.refusal(found.operator_id, 'operator.session_login_refused', 'operator_disabled');
      throw new ApiException('account_deactivated');
    }
    const outcome = await this.db.withBusiness(randomUUID(), async (trx) => {
      // D-088: the password was checked outside this transaction, so look again with the row locked.
      // A reset, change or disable has either committed (seen here) or waits and ends this session.
      const current = await this.lockCredential(trx, found.operator_id);
      if (current?.password_hash !== found.password_hash) return { kind: 'bad_password' as const };
      if (current.status !== 'active') return { kind: 'disabled' as const };
      const stage = current.must_change_password
        ? ('password_change' as const)
        : current.totp_enrolled_at === null
          ? ('mfa_enrolment' as const)
          : ('mfa_required' as const);
      const session = await this.sessions.create(trx, found.operator_id, stage);
      await this.audit.record(trx, {
        operatorId: found.operator_id,
        action: 'operator.session_login',
        outcome: 'success',
        reason: 'Password accepted; waiting for the next step',
        metadata: { nextStep: stage },
      });
      return { kind: 'ok' as const, stage, session };
    });
    if (outcome.kind === 'bad_password') {
      this.rate.recordSignInFailure('operator-login', subject, ip);
      await this.refusal(found.operator_id, 'operator.session_login_refused', 'bad_password');
      throw new ApiException('invalid_credentials');
    }
    if (outcome.kind === 'disabled') {
      await this.refusal(found.operator_id, 'operator.session_login_refused', 'operator_disabled');
      throw new ApiException('account_deactivated');
    }
    this.rate.clearSignInFailures('operator-login', subject, ip);
    return {
      status: NEXT[outcome.stage],
      sessionToken: outcome.session.token,
      expiresAt: outcome.session.expiresAt.toISOString(),
    };
  }

  /**
   * Locks the operator's credential row until the transaction ends. Every change to a sign-in takes
   * this lock (the command line's reset and disable included), so what is read after it is current.
   */
  private async lockCredential(trx: Tx, operatorId: string) {
    const credential = await trx
      .selectFrom('operator_credential')
      .select(['password_hash', 'must_change_password', 'totp_secret_enc', 'totp_enrolled_at'])
      .where('operator_id', '=', operatorId)
      .forUpdate()
      .executeTakeFirst();
    if (credential === undefined) return undefined;
    // a separate statement, so a disable that committed while we waited for the lock is seen
    const account = await trx
      .selectFrom('operator_account')
      .select('status')
      .where('id', '=', operatorId)
      .executeTakeFirst();
    return { ...credential, status: account?.status };
  }

  /**
   * For a request that already has a session: it must still be live once the lock is held, because
   * the check made on arrival may be out of date.
   */
  private async lockLiveSession(trx: Tx, operator: OperatorContext) {
    const current = await this.lockCredential(trx, operator.operatorId);
    const session = await trx
      .selectFrom('operator_session')
      .select('id')
      .where('id', '=', operator.sessionId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (current?.status !== 'active' || session === undefined) {
      throw new ApiException('unauthenticated');
    }
    return current;
  }

  /** Never throws: the caller refuses the request whatever happens here. */
  private async refusal(operatorId: string, action: OperatorWebAction, why: string): Promise<void> {
    try {
      await this.db.withBusiness(randomUUID(), (trx) =>
        this.audit.record(trx, {
          operatorId,
          action,
          outcome: 'refused',
          reason: 'Sign-in refused',
          metadata: { why },
        }),
      );
    } catch {
      this.logger.error('Could not write the audit record for a refused operator sign-in');
    }
  }

  me(operator: OperatorContext): OperatorMeDto {
    return {
      operatorId: operator.operatorId,
      handle: operator.handle,
      displayName: operator.displayName,
      stage: operator.stage,
      expiresAt: operator.expiresAt.toISOString(),
      idleExpiresAt: operator.idleExpiresAt.toISOString(),
    };
  }

  async logout(operator: OperatorContext): Promise<void> {
    await this.db.withBusiness(randomUUID(), async (trx) => {
      await this.sessions.revoke(trx, operator.sessionId, 'logout');
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.session_logout',
        outcome: 'success',
        reason: 'Operator signed out',
      });
    });
  }

  async revokeAll(operator: OperatorContext): Promise<void> {
    await this.db.withBusiness(randomUUID(), async (trx) => {
      // so that a sign-in under way is either finished (and ended here) or starts after this
      await this.lockCredential(trx, operator.operatorId);
      const n = await this.sessions.revokeAll(trx, operator.operatorId, 'revoked_by_operator');
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.sessions_revoked',
        outcome: 'success',
        reason: 'Operator ended all of their sessions',
        metadata: { sessions: n },
      });
    });
  }

  /** Needs the current password; ends every session (the operator signs in again). */
  async changePassword(
    operator: OperatorContext,
    ip: string,
    dto: { currentPassword: string; newPassword: string; code?: string; recoveryCode?: string },
  ): Promise<void> {
    this.rate.hitIp('operator-login', ip);
    await this.rate.attempt('operator-password', operator.operatorId, ip, () =>
      this.applyPasswordChange(operator, ip, dto),
    );
  }

  private async applyPasswordChange(
    operator: OperatorContext,
    ip: string,
    dto: { currentPassword: string; newPassword: string; code?: string; recoveryCode?: string },
  ): Promise<void> {
    const cred = await this.credential(operator.operatorId);
    // Once an authenticator is enrolled, changing the password also needs a fresh code (D-072): a stolen
    // session or a shoulder-surfed password alone cannot take the account over. A first sign-in with a
    // temporary password has no authenticator yet, so only the current password applies there.
    const needsFactor = cred.totp_enrolled_at !== null;
    if (needsFactor && (dto.code === undefined) === (dto.recoveryCode === undefined)) {
      throw new ApiException(
        'validation_failed',
        'Send your authenticator code (code) or a recoveryCode.',
      );
    }
    if (!needsFactor) return this.writeNewPassword(operator, ip, dto, cred, false);
    return this.rate.attempt('operator-mfa', operator.operatorId, ip, () =>
      this.writeNewPassword(operator, ip, dto, cred, true),
    );
  }

  private async writeNewPassword(
    operator: OperatorContext,
    ip: string,
    dto: { currentPassword: string; newPassword: string; code?: string; recoveryCode?: string },
    cred: Awaited<ReturnType<OperatorAuthService['credential']>>,
    needsFactor: boolean,
  ): Promise<void> {
    if (!(await this.passwords.verify(dto.currentPassword, cred.password_hash))) {
      this.rate.recordSignInFailure('operator-password', operator.operatorId, ip);
      // 400, not 401: the dashboard session is valid, only the typed password is wrong (D-078)
      throw new ApiException('validation_failed', 'The current password is not correct.', [
        {
          field: 'currentPassword',
          rule: 'incorrect',
          message: 'The current password is not correct.',
        },
      ]);
    }
    assertPasswordPolicy('newPassword', dto.newPassword, [
      cred.email,
      cred.email.split('@')[0] ?? '',
      operator.handle,
    ]);
    // D-089: as for business users (D-085), the temporary password is refused under any spelling
    if (isOperatorTemporaryPassword(dto.newPassword)) {
      throw new ApiException(
        'validation_failed',
        'Choose a password different from the temporary one.',
        [
          {
            field: 'newPassword',
            rule: 'sameAsCurrent',
            message: 'Choose a password different from the temporary one.',
          },
        ],
      );
    }
    if (await this.passwords.verify(dto.newPassword, cred.password_hash)) {
      throw new ApiException(
        'validation_failed',
        'Choose a password different from the current one.',
      );
    }
    const hash = await this.passwords.hash(dto.newPassword);
    const now = this.clock.now();
    const keys = needsFactor ? this.keys() : undefined;
    const changed = await this.db.withBusiness(randomUUID(), async (trx) => {
      // a reset or change since the check above ended this session, and must not be overwritten
      await this.lockLiveSession(trx, operator);
      if (needsFactor && keys !== undefined) {
        const factor = await this.consumeSecondFactor(
          trx,
          operator.operatorId,
          cred,
          keys,
          dto,
          now,
        );
        if (!factor.ok) return false;
      }
      await trx
        .updateTable('operator_credential')
        .set({
          password_hash: hash,
          must_change_password: false,
          password_changed_at: now,
          updated_at: now,
        })
        .where('operator_id', '=', operator.operatorId)
        .execute();
      await this.sessions.revokeAll(trx, operator.operatorId, 'password_changed');
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.password_changed',
        outcome: 'success',
        reason: 'Operator changed their password',
      });
      return true;
    });
    if (!changed) return this.mfaFailed(operator, ip);
    this.rate.clearSignInFailures('operator-mfa', operator.operatorId, ip);
  }

  /** Step 1 of enrolment: a fresh secret, stored encrypted, not yet active. Calling again replaces it. */
  async startEnrolment(operator: OperatorContext): Promise<OperatorMfaEnrolmentDto> {
    const keys = this.keys();
    const cred = await this.credential(operator.operatorId);
    const secret = newTotpSecret();
    await this.db.withBusiness(randomUUID(), async (trx) => {
      await this.lockLiveSession(trx, operator);
      await trx
        .updateTable('operator_credential')
        .set({
          totp_secret_enc: encryptSecret(keys.current, operator.operatorId, secret),
          updated_at: this.clock.now(),
        })
        .where('operator_id', '=', operator.operatorId)
        .where('totp_enrolled_at', 'is', null)
        .execute();
    });
    return { secret, otpauthUri: otpauthUri(secret, cred.email) };
  }

  /** Step 2: a valid code proves the authenticator works; MFA becomes active and the session fully active. */
  async confirmEnrolment(
    operator: OperatorContext,
    ip: string,
    code: string,
  ): Promise<OperatorEnrolmentConfirmedDto> {
    const keys = this.keys();
    return this.rate.attempt('operator-mfa', operator.operatorId, ip, () =>
      this.finishEnrolment(operator, ip, code, keys),
    );
  }

  private async finishEnrolment(
    operator: OperatorContext,
    ip: string,
    code: string,
    keys: ReturnType<OperatorAuthService['keys']>,
  ): Promise<OperatorEnrolmentConfirmedDto> {
    const cred = await this.credential(operator.operatorId);
    if (cred.totp_secret_enc === null || cred.totp_enrolled_at !== null) {
      throw new ApiException('conflict', 'Start enrolment first.');
    }
    const secret = decryptSecret(keys, operator.operatorId, cred.totp_secret_enc);
    const step =
      secret === undefined ? undefined : matchTotp(secret.secret, code, this.clock.now());
    if (step === undefined) await this.mfaFailed(operator, ip);
    const recovery = newRecoveryCodes();
    const session = await this.db.withBusiness(randomUUID(), async (trx) => {
      const current = await this.lockLiveSession(trx, operator);
      // the code was checked against this secret: not against one started since
      if (current.totp_secret_enc !== cred.totp_secret_enc) {
        throw new ApiException('conflict', 'Start enrolment again.');
      }
      const ok = await trx
        .updateTable('operator_credential')
        .set({
          totp_enrolled_at: this.clock.now(),
          totp_last_step: String(step),
          recovery_code_hashes: recovery.hashes,
          updated_at: this.clock.now(),
        })
        .where('operator_id', '=', operator.operatorId)
        .where('totp_enrolled_at', 'is', null)
        .returning('operator_id')
        .executeTakeFirst();
      if (ok === undefined) throw new ApiException('conflict', 'Already enrolled.');
      const next = await this.sessions.promote(trx, operator.sessionId, 'active');
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.mfa_enrolled',
        outcome: 'success',
        reason: 'Operator confirmed their authenticator',
      });
      return next;
    });
    this.rate.clearSignInFailures('operator-mfa', operator.operatorId, ip);
    return Object.assign(this.active(session), { recoveryCodes: recovery.codes });
  }

  /** Completes sign-in with a TOTP code (each 30-second step works once) or a one-time recovery code. */
  async verifyMfa(
    operator: OperatorContext,
    ip: string,
    dto: { code?: string; recoveryCode?: string },
  ): Promise<OperatorMfaVerifyResponseDto> {
    const keys = this.keys();
    if ((dto.code === undefined) === (dto.recoveryCode === undefined)) {
      throw new ApiException('validation_failed', 'Send either code or recoveryCode.');
    }
    return this.rate.attempt('operator-mfa', operator.operatorId, ip, () =>
      this.checkSecondFactor(operator, ip, dto, keys),
    );
  }

  private async checkSecondFactor(
    operator: OperatorContext,
    ip: string,
    dto: { code?: string; recoveryCode?: string },
    keys: ReturnType<OperatorAuthService['keys']>,
  ): Promise<OperatorMfaVerifyResponseDto> {
    const cred = await this.credential(operator.operatorId);
    if (cred.totp_secret_enc === null || cred.totp_enrolled_at === null) {
      throw new ApiException('conflict', 'Authenticator is not enrolled.');
    }
    const now = this.clock.now();
    const session = await this.db.withBusiness(randomUUID(), async (trx) => {
      await this.lockLiveSession(trx, operator);
      const factor = await this.consumeSecondFactor(trx, operator.operatorId, cred, keys, dto, now);
      if (!factor.ok) return undefined;
      // A recovery code means the authenticator is unavailable (lost, replaced or compromised). It signs the
      // operator in only far enough to enrol a NEW authenticator: the old secret and every remaining recovery
      // code are discarded, and fresh recovery codes are issued when the new authenticator is confirmed.
      const reenrol = factor.method === 'recovery';
      if (reenrol) {
        await trx
          .updateTable('operator_credential')
          .set({
            totp_secret_enc: null,
            totp_enrolled_at: null,
            totp_last_step: null,
            recovery_code_hashes: [],
            updated_at: now,
          })
          .where('operator_id', '=', operator.operatorId)
          .execute();
      }
      const next = await this.sessions.promote(
        trx,
        operator.sessionId,
        reenrol ? 'mfa_enrolment' : 'active',
      );
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.mfa_verified',
        outcome: 'success',
        reason: reenrol
          ? 'Operator signed in with a recovery code; a new authenticator must be enrolled'
          : 'Operator completed sign-in',
        metadata: { method: factor.method, reenrolmentRequired: reenrol },
      });
      return { next, reenrol };
    });
    if (session === undefined) return this.mfaFailed(operator, ip);
    this.rate.clearSignInFailures('operator-mfa', operator.operatorId, ip);
    if (session.reenrol) {
      return {
        status: 'mfa_enrolment_required',
        sessionToken: session.next.token,
        expiresAt: session.next.expiresAt.toISOString(),
        idleExpiresAt: session.next.idleExpiresAt.toISOString(),
      };
    }
    return this.active(session.next);
  }

  /**
   * Checks one authenticator code or one recovery code and CONSUMES it in the caller's transaction: a TOTP step
   * is accepted once (atomic replay guard) and a recovery code once. Used at sign-in and before a password change.
   */
  private async consumeSecondFactor(
    trx: Tx,
    operatorId: string,
    cred: { totp_secret_enc: string | null },
    keys: MfaKeys,
    dto: { code?: string; recoveryCode?: string },
    now: Date,
  ): Promise<{ ok: boolean; method: 'totp' | 'recovery' }> {
    if (dto.code !== undefined) {
      const secret =
        cred.totp_secret_enc === null
          ? undefined
          : decryptSecret(keys, operatorId, cred.totp_secret_enc);
      const step = secret === undefined ? undefined : matchTotp(secret.secret, dto.code, now);
      if (secret === undefined || step === undefined) return { ok: false, method: 'totp' };
      const reencrypt = secret.usedPrevious
        ? encryptSecret(keys.current, operatorId, secret.secret)
        : undefined;
      // atomic replay guard: the step must be newer than the last accepted one
      const used = await trx
        .updateTable('operator_credential')
        .set({
          totp_last_step: String(step),
          updated_at: now,
          ...(reencrypt === undefined ? {} : { totp_secret_enc: reencrypt }),
        })
        .where('operator_id', '=', operatorId)
        .where((eb) =>
          eb.or([eb('totp_last_step', 'is', null), eb('totp_last_step', '<', String(step))]),
        )
        .returning('operator_id')
        .executeTakeFirst();
      return { ok: used !== undefined, method: 'totp' };
    }
    const hash = hashRecoveryCode(dto.recoveryCode ?? '');
    const used = await trx
      .updateTable('operator_credential')
      .set({
        recovery_code_hashes: sql<string[]>`array_remove(recovery_code_hashes, ${hash})`,
        updated_at: now,
      })
      .where('operator_id', '=', operatorId)
      .where(sql<boolean>`${hash} = any(recovery_code_hashes)`)
      .returning('operator_id')
      .executeTakeFirst();
    return { ok: used !== undefined, method: 'recovery' };
  }

  /** Counts the failure durably (its own transaction), then refuses. Ends the session after too many. */
  private async mfaFailed(operator: OperatorContext, ip: string): Promise<never> {
    this.rate.recordSignInFailure('operator-mfa', operator.operatorId, ip);
    let ended = false;
    try {
      ended = await this.db.withBusiness(randomUUID(), async (trx) => {
        const over = await this.sessions.recordMfaFailure(
          trx,
          operator.sessionId,
          MFA_SESSION_FAILURES,
        );
        await this.audit.record(trx, {
          operatorId: operator.operatorId,
          action: 'operator.mfa_refused',
          outcome: 'refused',
          reason: 'Authenticator code refused',
          metadata: { sessionEnded: over },
        });
        return over;
      });
    } catch {
      this.logger.error('Could not record a refused operator MFA code');
    }
    throw new ApiException(ended ? 'unauthenticated' : 'invalid_code');
  }

  private active(s: { token: string; expiresAt: Date; idleExpiresAt: Date }): OperatorSessionDto {
    return {
      status: 'active',
      sessionToken: s.token,
      expiresAt: s.expiresAt.toISOString(),
      idleExpiresAt: s.idleExpiresAt.toISOString(),
    };
  }

  private async credential(operatorId: string) {
    const row = await this.db.withBusiness(randomUUID(), (trx: Tx) =>
      trx
        .selectFrom('operator_credential')
        .select(['email', 'password_hash', 'totp_secret_enc', 'totp_enrolled_at'])
        .where('operator_id', '=', operatorId)
        .executeTakeFirst(),
    );
    if (row === undefined) throw new ApiException('unauthenticated');
    return row;
  }
}
