import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../auth/audit.service.js';
import { generateCode } from '../auth/codes.js';
import { authorizeResetCode, authorizeStaffChange } from '../auth/rbac/staff-policy.js';
import { SessionService } from '../auth/session.service.js';
import type { ResetCodeDto, StaffMemberDto, UpdateStaffDto } from './dto/tenancy.dto.js';
import { loadActor, recordDenial } from './staff-support.js';

const HOUR_MS = 3_600_000;

interface StaffRow {
  id: string;
  display_name: string;
  email: string | null;
  phone: string | null;
  role: StaffMemberDto['role'];
  status: 'active' | 'deactivated';
  created_at: Date;
  deactivated_at: Date | string | null;
}

const STAFF_COLUMNS = [
  'id',
  'display_name',
  'email',
  'phone',
  'role',
  'status',
  'created_at',
  'deactivated_at',
] as const;

function toMember(r: StaffRow): StaffMemberDto {
  return {
    id: r.id,
    displayName: r.display_name,
    email: r.email,
    phone: r.phone,
    role: r.role,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    deactivatedAt: r.deactivated_at === null ? null : new Date(r.deactivated_at).toISOString(),
  };
}

/**
 * Staff management (BE-06, D-012). Every operation re-reads the caller inside its own transaction,
 * applies the pure rules in rbac/staff-policy.ts, and writes the audit record in the same
 * transaction. A refusal is returned out of the transaction (so its audit row commits) and only
 * then turned into a 403. Targets are looked up under row-level security: a user id from another
 * business is simply "not found".
 */
@Injectable()
export class StaffService {
  constructor(
    private readonly db: Database,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async list(auth: AuthContext): Promise<StaffMemberDto[]> {
    const rows = await this.db.withBusiness(auth.businessId, (trx) =>
      trx
        .selectFrom('app_user')
        .select(STAFF_COLUMNS)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
    );
    return rows.map(toMember);
  }

  async update(auth: AuthContext, targetId: string, dto: UpdateStaffDto): Promise<StaffMemberDto> {
    if (dto.displayName === undefined && dto.role === undefined && dto.status === undefined) {
      throw new ApiException('validation_failed', undefined, [
        { field: 'body', rule: 'atLeastOneField', message: 'Send at least one field to change.' },
      ]);
    }
    const outcome = await this.db.withBusiness(auth.businessId, async (trx) => {
      const actor = await loadActor(trx, auth);
      const target = await trx
        .selectFrom('app_user')
        .select(STAFF_COLUMNS)
        .where('id', '=', targetId)
        .forUpdate()
        .executeTakeFirst();
      if (target === undefined) return { kind: 'not_found' as const };

      const decision = authorizeStaffChange(actor, { id: target.id, role: target.role }, dto);
      if (!decision.allowed) {
        await recordDenial(this.audit, trx, auth, actor, decision, {
          operation: 'staff.update',
          targetUserId: target.id,
          ...(dto.role === undefined ? {} : { attemptedRole: dto.role }),
        });
        return { kind: 'denied' as const };
      }

      const now = this.clock.now();
      const set: {
        display_name?: string;
        role?: 'manager' | 'attendant';
        status?: 'active' | 'deactivated';
        deactivated_at?: Date | null;
      } = {};
      if (dto.displayName !== undefined) set.display_name = dto.displayName;
      if (dto.role !== undefined) set.role = dto.role;
      const deactivating = dto.status === 'deactivated' && target.status === 'active';
      const reactivating = dto.status === 'active' && target.status === 'deactivated';
      if (deactivating) {
        set.status = 'deactivated';
        set.deactivated_at = now;
      } else if (reactivating) {
        set.status = 'active';
        set.deactivated_at = null;
      }
      const updated =
        Object.keys(set).length === 0
          ? target
          : await trx
              .updateTable('app_user')
              .set(set)
              .where('id', '=', target.id)
              .returning(STAFF_COLUMNS)
              .executeTakeFirstOrThrow();
      // a deactivated person is signed out of every device immediately
      if (deactivating) await this.sessions.revokeUserSessions(trx, target.id, 'user_deactivated');

      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: actor.id,
        targetUserId: target.id,
        action: 'staff.updated',
        outcome: 'success',
        metadata: {
          fromRole: target.role,
          toRole: updated.role,
          fromStatus: target.status,
          toStatus: updated.status,
          renamed: dto.displayName !== undefined && dto.displayName !== target.display_name,
        },
      });
      return { kind: 'ok' as const, member: toMember(updated) };
    });
    if (outcome.kind === 'not_found') throw new ApiException('not_found');
    if (outcome.kind === 'denied') throw new ApiException('forbidden');
    return outcome.member;
  }

  /** Issues a one-time password-reset code for another person (D-011: staff are reset by the owner). */
  async issueResetCode(auth: AuthContext, targetId: string): Promise<ResetCodeDto> {
    const outcome = await this.db.withBusiness(auth.businessId, async (trx) => {
      const actor = await loadActor(trx, auth);
      const target = await trx
        .selectFrom('app_user')
        .select(['id', 'role', 'status'])
        .where('id', '=', targetId)
        .forUpdate()
        .executeTakeFirst();
      if (target === undefined) return { kind: 'not_found' as const };

      const decision = authorizeResetCode(actor, { id: target.id, role: target.role });
      if (!decision.allowed) {
        await recordDenial(this.audit, trx, auth, actor, decision, {
          operation: 'staff.reset_code',
          targetUserId: target.id,
        });
        return { kind: 'denied' as const };
      }
      if (target.status !== 'active') return { kind: 'deactivated' as const };

      const now = this.clock.now();
      // only the newest code works: earlier open codes for this person are spent
      await trx
        .updateTable('password_reset')
        .set({ used_at: now })
        .where('user_id', '=', target.id)
        .where('used_at', 'is', null)
        .execute();
      const expiresAt = new Date(now.getTime() + this.config.auth.resetCodeTtlHours * HOUR_MS);
      const { code, hash } = generateCode('rst', auth.businessId);
      await trx
        .insertInto('password_reset')
        .values({
          business_id: auth.businessId,
          user_id: target.id,
          token_hash: hash,
          created_by: actor.id,
          created_at: now,
          expires_at: expiresAt,
        })
        .execute();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: actor.id,
        targetUserId: target.id,
        action: 'staff.reset_code_issued',
        outcome: 'success',
      });
      return { kind: 'ok' as const, reset: { code, expiresAt: expiresAt.toISOString() } };
    });
    if (outcome.kind === 'not_found') throw new ApiException('not_found');
    if (outcome.kind === 'denied') throw new ApiException('forbidden');
    if (outcome.kind === 'deactivated') throw new ApiException('account_deactivated');
    return outcome.reset;
  }
}
