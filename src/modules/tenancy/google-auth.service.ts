import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { randomBytes, randomUUID } from 'node:crypto';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { AuditService } from '../auth/audit.service.js';
import { toSessionResponse, type SessionResponseDto } from '../auth/dto/session.dto.js';
import { GoogleIdTokenVerifier, type GoogleIdentity } from '../auth/google-id-token.js';
import { PasswordService } from '../auth/password.service.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import { SessionService } from '../auth/session.service.js';
import type { GoogleRegisterDto, GoogleSignInDto } from './dto/google.dto.js';
import type { RegisterResponseDto } from './dto/tenancy.dto.js';

/** Same rule as AuthService: the temporary password's hash is kept so it is refused for good (D-085). */
const keepTemporaryHash = sql<
  string | null
>`COALESCE(temporary_password_hash, CASE WHEN must_change_password THEN password_hash END)`;

const noAccount = (): ApiException =>
  new ApiException('not_found', 'No account uses this Google email yet.', [
    { field: 'idToken', rule: 'noAccount', message: 'No account uses this Google email yet.' },
  ]);

/**
 * Sign in with Google (D-091). Google proves the person controls a verified email address; that
 * email is the link to an account, exactly like the email in an email-and-password sign-in.
 *
 * - Sign-in: an active account with that email (owner, admin or staff) is signed in. A person who
 *   still had a temporary password no longer needs to choose one: the temporary password is retired
 *   (it stops working) and the person signs in with Google from then on.
 * - Sign-up: when no account has the email, a new business is created with the person as Owner.
 *   Their name comes from Google; they have no password (a random one nobody knows is stored).
 */
@Injectable()
export class GoogleAuthService {
  constructor(
    private readonly db: Database,
    private readonly google: GoogleIdTokenVerifier,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly rate: RateLimitService,
  ) {}

  async signIn(dto: GoogleSignInDto, ip: string): Promise<SessionResponseDto> {
    this.rate.hitIp('google', ip);
    const identity = await this.google.verify(dto.idToken);
    const found = await this.db.resolveLogin(identity.email);
    if (found === undefined) throw noAccount();

    const retiredHash = await this.unusableHash();
    const outcome = await this.db.withBusiness(found.businessId, async (trx) => {
      const user = await trx
        .selectFrom('app_user')
        .select(['id', 'role', 'display_name', 'status', 'must_change_password'])
        .where('id', '=', found.userId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (user === undefined) return { kind: 'missing' as const };
      if (user.status !== 'active') return { kind: 'deactivated' as const, userId: user.id };
      if (user.must_change_password) {
        await trx
          .updateTable('app_user')
          .set({
            temporary_password_hash: keepTemporaryHash,
            password_hash: retiredHash,
            must_change_password: false,
          })
          .where('id', '=', user.id)
          .execute();
      }
      const session = await this.sessions.start(trx, {
        businessId: found.businessId,
        userId: user.id,
        deviceId: dto.deviceId,
        deviceLabel: dto.deviceLabel,
      });
      await this.audit.record(trx, {
        businessId: found.businessId,
        actorUserId: user.id,
        targetUserId: user.id,
        action: 'auth.signed_in',
        outcome: 'success',
        metadata: { via: 'google' },
      });
      return { kind: 'ok' as const, session, user };
    });

    if (outcome.kind === 'missing') throw noAccount();
    if (outcome.kind === 'deactivated') {
      await this.audit.recordStandalone({
        businessId: found.businessId,
        actorUserId: null,
        targetUserId: outcome.userId,
        action: 'auth.sign_in_failed',
        outcome: 'denied',
        metadata: { reason: 'deactivated' },
      });
      throw new ApiException('account_deactivated');
    }
    return toSessionResponse(outcome.session, {
      id: outcome.user.id,
      displayName: outcome.user.display_name,
      role: outcome.user.role,
    });
  }

  async register(dto: GoogleRegisterDto, ip: string): Promise<RegisterResponseDto> {
    this.rate.hitIp('register', ip);
    const identity = await this.google.verify(dto.idToken);
    // friendly early answer; the unique index on login_identity is what actually guarantees it
    if ((await this.db.resolveLogin(identity.email)) !== undefined) {
      throw new ApiException(
        'conflict',
        'An account with this Google email already exists. Use “Continue with Google” to sign in.',
      );
    }
    const passwordHash = await this.unusableHash();
    const ownerName = displayNameFor(identity);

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
      const owner = await trx
        .insertInto('app_user')
        .values({
          business_id: businessId,
          role: 'owner',
          display_name: ownerName,
          email: identity.email,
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
          registrationInviteId: null,
          openSignUp: true,
          via: 'google',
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

  /** A real Argon2id hash of 32 random bytes that are thrown away: no password can ever match it. */
  private unusableHash(): Promise<string> {
    return this.passwords.hash(randomBytes(32).toString('base64url'));
  }
}

function displayNameFor(identity: GoogleIdentity): string {
  if (identity.name !== undefined) return identity.name;
  const local = identity.email.split('@')[0] ?? '';
  return local === '' ? 'Owner' : local.slice(0, 200);
}
