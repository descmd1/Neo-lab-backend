import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import type { OperatorStage } from '../../platform/http/access.js';
import { ApiException } from '../../platform/http/errors.js';

/**
 * Platform Operator web sessions (D-071). Completely separate from business sessions: a different token
 * shape (`ops.` + 256 random bits, not a JWT), a different table, no business id, no role.
 *
 * Stages: `password_change`, `mfa_enrolment` and `mfa_required` are PENDING (short life, only the
 * routes that finish them accept them); `active` is the only stage that can use the dashboard, and it
 * is reached only after MFA. Every request is re-checked in the database (session not revoked, not
 * expired, operator still ACTIVE), so logging out, revoking or disabling an operator takes effect at once.
 * The token is rotated when the stage changes, so a pending token is never the active one.
 */
export const OPERATOR_TOKEN_RE = /^ops\.[A-Za-z0-9_-]{43}$/;

export interface OperatorContext {
  sessionId: string;
  operatorId: string;
  handle: string;
  displayName: string;
  stage: OperatorStage;
  expiresAt: Date;
  idleExpiresAt: Date;
}

export interface IssuedOperatorToken {
  token: string;
  expiresAt: Date;
  idleExpiresAt: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    operator?: OperatorContext;
  }
}

const hashToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');
const newToken = (): string => `ops.${randomBytes(32).toString('base64url')}`;

@Injectable()
export class OperatorSessionService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private lifetimes(stage: OperatorStage): { expiresAt: Date; idleExpiresAt: Date } {
    const now = this.clock.now().getTime();
    const o = this.config.auth.operator;
    if (stage !== 'active') {
      const end = new Date(now + o.challengeMinutes * 60_000);
      return { expiresAt: end, idleExpiresAt: end };
    }
    const expiresAt = new Date(now + o.maxHours * 3_600_000);
    return {
      expiresAt,
      idleExpiresAt: new Date(Math.min(now + o.idleMinutes * 60_000, expiresAt.getTime())),
    };
  }

  /** Opens a session in `stage` and returns its one and only plaintext token. */
  async create(trx: Tx, operatorId: string, stage: OperatorStage): Promise<IssuedOperatorToken> {
    const token = newToken();
    const now = this.clock.now();
    const life = this.lifetimes(stage);
    await trx
      .insertInto('operator_session')
      .values({
        operator_id: operatorId,
        token_hash: hashToken(token),
        stage,
        created_at: now,
        expires_at: life.expiresAt,
        idle_expires_at: life.idleExpiresAt,
        last_seen_at: now,
      })
      .execute();
    return { token, ...life };
  }

  /** Moves a session to a new stage under a NEW token (the old one stops working). */
  async promote(trx: Tx, sessionId: string, stage: OperatorStage): Promise<IssuedOperatorToken> {
    const token = newToken();
    const life = this.lifetimes(stage);
    const moved = await trx
      .updateTable('operator_session')
      .set({
        token_hash: hashToken(token),
        stage,
        expires_at: life.expiresAt,
        idle_expires_at: life.idleExpiresAt,
        last_seen_at: this.clock.now(),
        mfa_failures: 0,
      })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    // signed out in the meantime: undo the step rather than hand out a token that does not work
    if (moved.numUpdatedRows === 0n) throw new ApiException('unauthenticated');
    return { token, ...life };
  }

  /** The caller of a request, or undefined for any problem. Slides the idle window of an active session. */
  async authenticate(
    token: string,
    allowed: readonly OperatorStage[],
  ): Promise<OperatorContext | undefined> {
    if (!OPERATOR_TOKEN_RE.test(token)) return undefined;
    const now = this.clock.now();
    return this.db.withBusiness(randomUUID(), async (trx) => {
      const row = await trx
        .selectFrom('operator_session as s')
        .innerJoin('operator_account as a', 'a.id', 's.operator_id')
        .select([
          's.id as sessionId',
          's.operator_id as operatorId',
          's.stage',
          's.expires_at',
          's.idle_expires_at',
          'a.handle',
          'a.display_name',
          'a.status',
        ])
        .where('s.token_hash', '=', hashToken(token))
        .where('s.revoked_at', 'is', null)
        .executeTakeFirst();
      if (row === undefined) return undefined;
      if (row.status !== 'active') return undefined;
      if (row.expires_at <= now || row.idle_expires_at <= now) return undefined;
      if (!allowed.includes(row.stage)) return undefined;
      let idleExpiresAt = row.idle_expires_at;
      if (row.stage === 'active') {
        const slid = Math.min(
          now.getTime() + this.config.auth.operator.idleMinutes * 60_000,
          row.expires_at.getTime(),
        );
        idleExpiresAt = new Date(slid);
        await trx
          .updateTable('operator_session')
          .set({ last_seen_at: now, idle_expires_at: idleExpiresAt })
          .where('id', '=', row.sessionId)
          .execute();
      }
      return {
        sessionId: row.sessionId,
        operatorId: row.operatorId,
        handle: row.handle,
        displayName: row.display_name,
        stage: row.stage,
        expiresAt: row.expires_at,
        idleExpiresAt,
      };
    });
  }

  async revoke(trx: Tx, sessionId: string, reason: string): Promise<void> {
    await trx
      .updateTable('operator_session')
      .set({ revoked_at: this.clock.now(), revoked_reason: reason })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  /** Ends every open session of an operator (password change, "sign out everywhere"). */
  async revokeAll(trx: Tx, operatorId: string, reason: string): Promise<number> {
    const res = await trx
      .updateTable('operator_session')
      .set({ revoked_at: this.clock.now(), revoked_reason: reason })
      .where('operator_id', '=', operatorId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(res.numUpdatedRows);
  }

  /** Counts a wrong MFA code on this session; the session is ended after `limit` failures. */
  async recordMfaFailure(trx: Tx, sessionId: string, limit: number): Promise<boolean> {
    const row = await trx
      .updateTable('operator_session')
      .set((eb) => ({ mfa_failures: eb('mfa_failures', '+', 1) }))
      .where('id', '=', sessionId)
      .returning('mfa_failures')
      .executeTakeFirst();
    if (row !== undefined && row.mfa_failures >= limit) {
      await this.revoke(trx, sessionId, 'too_many_mfa_failures');
      return true;
    }
    return false;
  }
}
