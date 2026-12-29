import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from '../auth/auth-context.js';
import { AuditService } from '../auth/audit.service.js';
import { generateCode, parseCode } from '../auth/codes.js';
import { toSessionResponse, type SessionResponseDto } from '../auth/dto/session.dto.js';
import { assertPasswordPolicy, PasswordService } from '../auth/password.service.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import { authorizeInvite } from '../auth/rbac/staff-policy.js';
import { SessionService } from '../auth/session.service.js';
import type {
  AcceptInviteDto,
  CreateInviteDto,
  InviteCreatedDto,
  InviteDto,
} from './dto/tenancy.dto.js';
import { loadActor, recordDenial } from './staff-support.js';

const HOUR_MS = 3_600_000;
const LIST_LIMIT = 200;

/**
 * Staff invitations (BE-06, D-011/D-012). An invite is a one-time code the owner or manager hands
 * over (for example on WhatsApp). It is stored hashed, expires, can be revoked, and can be used
 * exactly once. Whoever accepts becomes exactly the invited role: the role is read from the
 * invite row, never from the request, and the database re-checks it.
 */
@Injectable()
export class InviteService {
  constructor(
    private readonly db: Database,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly rate: RateLimitService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(auth: AuthContext, dto: CreateInviteDto): Promise<InviteCreatedDto> {
    // the outcome is returned, not thrown, so a refusal's audit record is committed
    const outcome = await this.db.withBusiness(auth.businessId, async (trx) => {
      const actor = await loadActor(trx, auth);
      const decision = authorizeInvite(actor.role, dto.role);
      if (!decision.allowed) {
        await recordDenial(this.audit, trx, auth, actor, decision, {
          operation: 'invite.create',
          attemptedRole: dto.role,
        });
        return { denied: true as const };
      }
      const now = this.clock.now();
      const expiresAt = new Date(now.getTime() + this.config.auth.inviteTtlHours * HOUR_MS);
      const { code, hash } = generateCode('inv', auth.businessId);
      const row = await trx
        .insertInto('invite')
        .values({
          business_id: auth.businessId,
          role: dto.role,
          invitee_name: dto.inviteeName ?? null,
          token_hash: hash,
          created_by: actor.id,
          created_at: now,
          expires_at: expiresAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: actor.id,
        action: 'invite.created',
        outcome: 'success',
        metadata: { inviteId: row.id, role: dto.role },
      });
      return {
        denied: false as const,
        invite: {
          id: row.id,
          code,
          role: dto.role,
          inviteeName: dto.inviteeName ?? null,
          expiresAt: expiresAt.toISOString(),
        },
      };
    });
    if (outcome.denied) throw new ApiException('forbidden');
    return outcome.invite;
  }

  async list(auth: AuthContext): Promise<InviteDto[]> {
    const now = this.clock.now();
    const rows = await this.db.withBusiness(auth.businessId, (trx) =>
      trx
        .selectFrom('invite')
        .select([
          'id',
          'role',
          'invitee_name',
          'created_at',
          'expires_at',
          'accepted_at',
          'revoked_at',
        ])
        .orderBy('created_at', 'desc')
        .limit(LIST_LIMIT)
        .execute(),
    );
    return rows.map((r) => ({
      id: r.id,
      role: r.role,
      inviteeName: r.invitee_name,
      status:
        r.accepted_at !== null
          ? 'accepted'
          : r.revoked_at !== null
            ? 'revoked'
            : r.expires_at <= now
              ? 'expired'
              : 'pending',
      createdAt: r.created_at.toISOString(),
      expiresAt: r.expires_at.toISOString(),
    }));
  }

  /** Revokes an unused invite. Idempotent for an already revoked or expired one. */
  async revoke(auth: AuthContext, inviteId: string): Promise<void> {
    const outcome = await this.db.withBusiness(auth.businessId, async (trx) => {
      const actor = await loadActor(trx, auth);
      const invite = await trx
        .selectFrom('invite')
        .select(['id', 'role', 'accepted_at', 'revoked_at'])
        .where('id', '=', inviteId)
        .forUpdate()
        .executeTakeFirst();
      if (invite === undefined) return 'not_found' as const;
      const decision = authorizeInvite(actor.role, invite.role);
      if (!decision.allowed) {
        await recordDenial(this.audit, trx, auth, actor, decision, {
          operation: 'invite.revoke',
          attemptedRole: invite.role,
        });
        return 'denied' as const;
      }
      if (invite.accepted_at !== null) return 'used' as const;
      if (invite.revoked_at === null) {
        await trx
          .updateTable('invite')
          .set({ revoked_at: this.clock.now() })
          .where('id', '=', invite.id)
          .execute();
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: actor.id,
          action: 'invite.revoked',
          outcome: 'success',
          metadata: { inviteId: invite.id, role: invite.role },
        });
      }
      return 'ok' as const;
    });
    if (outcome === 'not_found') throw new ApiException('not_found');
    if (outcome === 'denied') throw new ApiException('forbidden');
    if (outcome === 'used') throw new ApiException('code_used');
  }

  /** Redeems an invite: creates the user, spends the code and signs the person in, atomically. */
  async accept(dto: AcceptInviteDto, ip: string): Promise<SessionResponseDto> {
    this.rate.hitIp('accept-invite', ip);
    const parsed = parseCode('inv', dto.code);
    if (parsed === undefined) throw new ApiException('invalid_code');
    if (dto.email === undefined && dto.phone === undefined) {
      throw new ApiException('validation_failed', undefined, [
        {
          field: 'email',
          rule: 'identifierRequired',
          message: 'Provide an email address or a phone number to sign in with.',
        },
      ]);
    }
    assertPasswordPolicy('password', dto.password, [
      dto.email ?? '',
      dto.email?.split('@')[0] ?? '',
      dto.phone ?? '',
      dto.displayName,
    ]);
    const passwordHash = await this.passwords.hash(dto.password);

    return this.db.withBusiness(parsed.businessId, async (trx) => {
      const now = this.clock.now();
      const invite = await trx
        .selectFrom('invite')
        .select(['id', 'role', 'expires_at', 'accepted_at', 'revoked_at', 'created_by'])
        .where('token_hash', '=', parsed.hash)
        .forUpdate() // two people redeeming the same code cannot both win
        .executeTakeFirst();
      if (invite === undefined || invite.revoked_at !== null) {
        throw new ApiException('invalid_code');
      }
      if (invite.accepted_at !== null) throw new ApiException('code_used');
      if (invite.expires_at <= now) throw new ApiException('code_expired');
      // the issuer must still be allowed to invite this role (covers codes issued before D-078)
      const issuer = await trx
        .selectFrom('app_user')
        .select(['role', 'status'])
        .where('id', '=', invite.created_by)
        .executeTakeFirst();
      if (issuer?.status !== 'active' || !authorizeInvite(issuer.role, invite.role).allowed) {
        throw new ApiException('invalid_code');
      }

      // a duplicate email/phone raises a unique violation, which rolls back everything here and
      // leaves the invite unspent so the person can retry with another identifier
      const user = await trx
        .insertInto('app_user')
        .values({
          business_id: parsed.businessId,
          role: invite.role,
          display_name: dto.displayName,
          email: dto.email ?? null,
          phone: dto.phone ?? null,
          password_hash: passwordHash,
        })
        .returning(['id', 'display_name', 'role'])
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('invite')
        .set({ accepted_at: now, accepted_user_id: user.id })
        .where('id', '=', invite.id)
        .execute();
      const issued = await this.sessions.start(trx, {
        businessId: parsed.businessId,
        userId: user.id,
        deviceId: dto.deviceId,
        deviceLabel: dto.deviceLabel,
      });
      await this.audit.record(trx, {
        businessId: parsed.businessId,
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'invite.accepted',
        outcome: 'success',
        metadata: { inviteId: invite.id, role: invite.role },
      });
      return toSessionResponse(issued, {
        id: user.id,
        displayName: user.display_name,
        role: user.role,
      });
    });
  }
}
