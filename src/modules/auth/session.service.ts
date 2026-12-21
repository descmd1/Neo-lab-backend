import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import type { Role, SessionRevokedReason } from '../../platform/database/db-types.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from './auth-context.js';
import { AuditService } from './audit.service.js';
import { generateCode, parseCode } from './codes.js';
import type { AccessClaims } from './token.service.js';
import { TokenService } from './token.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

export interface IssuedSession {
  sessionId: string;
  deviceId: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

/** A refreshed session plus who the person is NOW (role and name read in the refresh transaction). */
export interface RefreshedSession extends IssuedSession {
  user: { id: string; displayName: string; role: Role };
}

export interface StartSessionInput {
  businessId: string;
  userId: string;
  /** a device id the client remembered from an earlier sign-in; ignored unless it is this user's */
  deviceId?: string | undefined;
  deviceLabel?: string | undefined;
}

type RefreshOutcome =
  { kind: 'ok'; session: RefreshedSession } | { kind: 'invalid' } | { kind: 'reuse' };

/**
 * Sessions and tokens. One session is one signed-in device. It owns a chain of single-use refresh
 * tokens; presenting a token that was already used is treated as theft and revokes the session.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly db: Database,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Starts a session inside the caller's tenant transaction (so it is atomic with sign-up etc.). */
  async start(trx: Tx, input: StartSessionInput): Promise<IssuedSession> {
    const now = this.clock.now();
    const deviceId = await this.resolveDevice(trx, input, now);
    const sessionExpires = new Date(now.getTime() + this.config.auth.sessionMaxDays * DAY_MS);
    const session = await trx
      .insertInto('auth_session')
      .values({
        business_id: input.businessId,
        user_id: input.userId,
        device_id: deviceId,
        created_at: now,
        expires_at: sessionExpires,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return this.issue(trx, {
      businessId: input.businessId,
      userId: input.userId,
      sessionId: session.id,
      deviceId,
      sessionExpires,
      now,
    });
  }

  /** Exchanges a refresh token for a new pair. Always 401 on any problem, never says why. */
  /**
   * Exchanges a single-use refresh token for a new pair. Also returns the person's CURRENT role and
   * name, read from the same row (in the same transaction) as the account status check, so a role
   * change made since sign-in reaches the device at its next renewal (decision DEF-028 B1).
   */
  async refresh(rawToken: string): Promise<RefreshedSession> {
    const parsed = parseCode('rt', rawToken);
    if (parsed === undefined) throw new ApiException('unauthenticated');

    // The outcome is returned (not thrown) so the revocation done on reuse is committed.
    const outcome = await this.db.withBusiness(
      parsed.businessId,
      async (trx): Promise<RefreshOutcome> => {
        const now = this.clock.now();
        const token = await trx
          .selectFrom('refresh_token')
          .select(['id', 'session_id', 'expires_at', 'used_at'])
          .where('token_hash', '=', parsed.hash)
          .forUpdate()
          .executeTakeFirst();
        if (token === undefined) return { kind: 'invalid' };

        const session = await trx
          .selectFrom('auth_session')
          .select(['id', 'user_id', 'device_id', 'expires_at', 'revoked_at'])
          .where('id', '=', token.session_id)
          .executeTakeFirstOrThrow();

        if (token.used_at !== null) {
          if (session.revoked_at === null) {
            await this.revoke(trx, session.id, 'reuse_detected', now);
            await this.audit.record(trx, {
              businessId: parsed.businessId,
              actorUserId: session.user_id,
              targetUserId: session.user_id,
              action: 'session.refresh_reuse_detected',
              outcome: 'denied',
              metadata: { sessionId: session.id },
            });
          }
          return { kind: 'reuse' };
        }
        if (session.revoked_at !== null || session.expires_at <= now || token.expires_at <= now) {
          return { kind: 'invalid' };
        }
        const user = await trx
          .selectFrom('app_user')
          .select(['status', 'role', 'display_name'])
          .where('id', '=', session.user_id)
          .executeTakeFirst();
        if (user?.status !== 'active') return { kind: 'invalid' };

        await trx
          .updateTable('refresh_token')
          .set({ used_at: now })
          .where('id', '=', token.id)
          .execute();
        await trx
          .updateTable('device')
          .set({ last_seen_at: now })
          .where('id', '=', session.device_id)
          .execute();
        const issued = await this.issue(trx, {
          businessId: parsed.businessId,
          userId: session.user_id,
          sessionId: session.id,
          deviceId: session.device_id,
          sessionExpires: session.expires_at,
          now,
        });
        return {
          kind: 'ok',
          session: {
            ...issued,
            user: { id: session.user_id, displayName: user.display_name, role: user.role },
          },
        };
      },
    );
    if (outcome.kind !== 'ok') throw new ApiException('unauthenticated');
    return outcome.session;
  }

  /** Signs a device out. Idempotent: an unknown or already-revoked token is not an error. */
  async logout(rawToken: string): Promise<void> {
    const parsed = parseCode('rt', rawToken);
    if (parsed === undefined) return;
    await this.db.withBusiness(parsed.businessId, async (trx) => {
      const token = await trx
        .selectFrom('refresh_token as t')
        .innerJoin('auth_session as s', 's.id', 't.session_id')
        .select(['t.session_id', 's.user_id', 's.revoked_at'])
        .where('t.token_hash', '=', parsed.hash)
        .executeTakeFirst();
      if (token !== undefined) {
        await this.revoke(trx, token.session_id, 'logout', this.clock.now());
        // recorded once: signing out an already-ended session again changes nothing
        if (token.revoked_at === null) {
          await this.audit.record(trx, {
            businessId: parsed.businessId,
            actorUserId: token.user_id,
            targetUserId: token.user_id,
            action: 'auth.signed_out',
            outcome: 'success',
            metadata: {},
          });
        }
      }
    });
  }

  /**
   * Per-request check of an access token's claims against the database: the session must be live,
   * the user active, and the device the one the session was issued to. The role used for
   * authorization is read here, so role changes and deactivation apply immediately.
   */
  async authenticate(claims: AccessClaims): Promise<AuthContext | undefined> {
    const now = this.clock.now();
    return this.db.withBusiness(claims.businessId, async (trx) => {
      const row = await trx
        .selectFrom('auth_session as s')
        .innerJoin('app_user as u', (join) =>
          join.onRef('u.business_id', '=', 's.business_id').onRef('u.id', '=', 's.user_id'),
        )
        .select([
          'u.id as user_id',
          'u.business_id as business_id',
          'u.role as role',
          'u.display_name as display_name',
          'u.status as status',
          'u.must_change_password as must_change_password',
          's.id as session_id',
          's.device_id as device_id',
          's.expires_at as expires_at',
          's.revoked_at as revoked_at',
        ])
        .where('s.id', '=', claims.sessionId)
        .where('s.user_id', '=', claims.userId)
        .where('s.device_id', '=', claims.deviceId)
        .executeTakeFirst();
      if (
        row === undefined ||
        row.status !== 'active' ||
        row.revoked_at !== null ||
        row.expires_at <= now
      ) {
        return undefined;
      }
      return {
        userId: row.user_id,
        businessId: row.business_id,
        role: row.role,
        displayName: row.display_name,
        sessionId: row.session_id,
        deviceId: row.device_id,
        mustChangePassword: row.must_change_password,
      };
    });
  }

  /** Revokes every live session of a user, optionally keeping one (the caller's own). */
  async revokeUserSessions(
    trx: Tx,
    userId: string,
    reason: SessionRevokedReason,
    exceptSessionId?: string,
  ): Promise<void> {
    let q = trx
      .updateTable('auth_session')
      .set({ revoked_at: this.clock.now(), revoked_reason: reason })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null);
    if (exceptSessionId !== undefined) q = q.where('id', '!=', exceptSessionId);
    await q.execute();
  }

  private async revoke(
    trx: Tx,
    sessionId: string,
    reason: SessionRevokedReason,
    now: Date,
  ): Promise<void> {
    await trx
      .updateTable('auth_session')
      .set({ revoked_at: now, revoked_reason: reason })
      .where('id', '=', sessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  private async resolveDevice(trx: Tx, input: StartSessionInput, now: Date): Promise<string> {
    if (input.deviceId !== undefined && UUID_RE.test(input.deviceId)) {
      const existing = await trx
        .selectFrom('device')
        .select('id')
        .where('id', '=', input.deviceId)
        .where('user_id', '=', input.userId)
        .executeTakeFirst();
      if (existing !== undefined) {
        await trx
          .updateTable('device')
          .set({ last_seen_at: now })
          .where('id', '=', existing.id)
          .execute();
        return existing.id;
      }
    }
    const created = await trx
      .insertInto('device')
      .values({
        business_id: input.businessId,
        user_id: input.userId,
        label: input.deviceLabel?.trim() === '' ? null : (input.deviceLabel?.trim() ?? null),
        created_at: now,
        last_seen_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return created.id;
  }

  private async issue(
    trx: Tx,
    p: {
      businessId: string;
      userId: string;
      sessionId: string;
      deviceId: string;
      sessionExpires: Date;
      now: Date;
    },
  ): Promise<IssuedSession> {
    const refresh = generateCode('rt', p.businessId);
    const refreshExpires = new Date(
      Math.min(
        p.now.getTime() + this.config.auth.refreshTokenTtlDays * DAY_MS,
        p.sessionExpires.getTime(),
      ),
    );
    await trx
      .insertInto('refresh_token')
      .values({
        business_id: p.businessId,
        session_id: p.sessionId,
        token_hash: refresh.hash,
        created_at: p.now,
        expires_at: refreshExpires,
      })
      .execute();
    const access = await this.tokens.issue({
      userId: p.userId,
      businessId: p.businessId,
      sessionId: p.sessionId,
      deviceId: p.deviceId,
    });
    return {
      sessionId: p.sessionId,
      deviceId: p.deviceId,
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken: refresh.code,
      refreshTokenExpiresAt: refreshExpires,
    };
  }
}
