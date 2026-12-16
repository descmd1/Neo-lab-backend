import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database } from '../../platform/database/database.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import type { OperatorContext } from '../auth/operator-session.service.js';
import type { Plain } from '../auth/dto/session.dto.js';
import {
  DEFAULT_INVITE_DAYS,
  RegistrationInviteService,
  type InviteRecord,
} from '../tenancy/registration-invite.service.js';
import type {
  CreatedRegistrationInviteDto,
  RegistrationInviteDto,
  RegistrationInvitePageDto,
} from './dto/operator-invites.dto.js';
import { OperatorAuditService } from './operator-audit.service.js';

const DEFAULT_INVITE_NOTE = 'Issued through the operator dashboard';
const DAY_MS = 86_400_000;

function toDto(r: InviteRecord): Plain<RegistrationInviteDto> {
  return {
    id: r.id,
    email: r.email,
    status: r.status,
    note: r.note,
    issuedBy: r.issuedBy,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    usedAt: r.usedAt?.toISOString() ?? null,
    revokedAt: r.revokedAt?.toISOString() ?? null,
  };
}

/**
 * Registration invitations for a signed-in Platform Operator (D-071). The route guard has already proved
 * the session; every change runs in ONE transaction with its audit row, so no audit row means no change.
 * Issuance and revocation rules live in RegistrationInviteService (shared with the command line).
 */
@Injectable()
export class OperatorApiService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly rate: RateLimitService,
    private readonly invites: RegistrationInviteService,
    private readonly audit: OperatorAuditService,
  ) {}

  async create(
    operator: OperatorContext,
    ip: string,
    body: { email: string; validityDays?: number; note?: string },
  ): Promise<CreatedRegistrationInviteDto> {
    this.rate.hitIp('operator-invite', ip);
    const days = body.validityDays ?? DEFAULT_INVITE_DAYS;
    const note = body.note?.trim() || DEFAULT_INVITE_NOTE;
    const at = this.clock.now();
    const id = randomUUID();
    return this.db.withBusiness(randomUUID(), async (trx) => {
      const issued = await this.invites.issue(trx, {
        id,
        email: body.email,
        days,
        note,
        operatorId: operator.operatorId,
        operatorHandle: operator.handle,
        at,
      });
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.registration_invite_created',
        outcome: 'success',
        reason: 'Registration invitation issued through the operator dashboard',
        metadata: {
          registrationInviteId: id,
          boundEmail: body.email,
          note,
          validityDays: days,
          expiresAt: new Date(at.getTime() + days * DAY_MS).toISOString(),
        },
      });
      return { ...toDto(await this.invites.find(trx, id, at)), code: issued.code };
    });
  }

  async revoke(operator: OperatorContext, ip: string, id: string): Promise<RegistrationInviteDto> {
    this.rate.hitIp('operator-invite', ip);
    const at = this.clock.now();
    return this.db.withBusiness(randomUUID(), async (trx) => {
      await this.invites.revoke(trx, id, at);
      await this.audit.record(trx, {
        operatorId: operator.operatorId,
        action: 'operator.registration_invite_revoked',
        outcome: 'success',
        reason: 'Registration invitation revoked through the operator dashboard',
        metadata: { registrationInviteId: id },
      });
      return toDto(await this.invites.find(trx, id, at));
    });
  }

  async list(page: number, pageSize: number): Promise<RegistrationInvitePageDto> {
    const at = this.clock.now();
    return this.db.withBusiness(randomUUID(), async (trx) => {
      const { items, total } = await this.invites.list(trx, page, pageSize, at);
      return { items: items.map(toDto), page, pageSize, total };
    });
  }

  async detail(id: string): Promise<RegistrationInviteDto> {
    const at = this.clock.now();
    return this.db.withBusiness(randomUUID(), async (trx) =>
      toDto(await this.invites.find(trx, id, at)),
    );
  }
}
