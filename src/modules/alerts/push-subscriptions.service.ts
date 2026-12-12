import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { AuditService } from '../auth/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';

export interface PushSubscriptionView {
  id: string;
  status: 'active';
  createdAt: string;
  lastRegisteredAt: string;
}

@Injectable()
export class PushSubscriptionsService {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Registers this browser for the signed-in user. Idempotent: the same endpoint again updates the
   * keys and takes the existing row (and re-activates it if it had been revoked) instead of adding
   * a second one. The same device signed in by another user of the same business moves to that
   * user. The endpoint and keys are never returned or logged.
   */
  async register(
    auth: AuthContext,
    input: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string },
  ): Promise<PushSubscriptionView> {
    const now = this.clock.now();
    return this.db.withBusiness(auth.businessId, async (trx) => {
      const row = await trx
        .insertInto('push_subscription')
        .values({
          business_id: auth.businessId,
          user_id: auth.userId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          user_agent: input.userAgent ?? null,
          created_at: now,
          last_registered_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['business_id', 'endpoint']).doUpdateSet({
            user_id: auth.userId,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            user_agent: input.userAgent ?? null,
            last_registered_at: now,
            revoked_at: null,
            revoked_reason: null,
          }),
        )
        .returning(['id', 'created_at', 'last_registered_at'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'push.subscription_registered',
        outcome: 'success',
        metadata: { subscriptionId: row.id },
      });
      return {
        id: row.id,
        status: 'active',
        createdAt: new Date(row.created_at).toISOString(),
        lastRegisteredAt: new Date(row.last_registered_at).toISOString(),
      };
    });
  }

  /**
   * Revokes one of the caller's own subscriptions. Another user's, another business's and an
   * unknown id are all the same 404. Repeating it is accepted. Deliveries not yet sent to it are
   * skipped.
   */
  async revoke(auth: AuthContext, id: string): Promise<void> {
    const now = this.clock.now();
    await this.db.withBusiness(auth.businessId, async (trx) => {
      const sub = await trx
        .selectFrom('push_subscription')
        .select(['id', 'revoked_at'])
        .where('id', '=', id)
        .where('user_id', '=', auth.userId)
        .forUpdate()
        .executeTakeFirst();
      if (sub === undefined) throw new ApiException('not_found', 'Subscription not found.');
      if (sub.revoked_at !== null) return;
      await trx
        .updateTable('push_subscription')
        .set({ revoked_at: now, revoked_reason: 'user' })
        .where('id', '=', id)
        .execute();
      await trx
        .updateTable('push_delivery')
        .set({ status: 'skipped', locked_until: null, last_error: 'subscription_revoked' })
        .where('subscription_id', '=', id)
        .where('status', 'in', ['pending', 'sending'])
        .execute();
      await this.audit.record(trx, {
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: 'push.subscription_revoked',
        outcome: 'success',
        metadata: { subscriptionId: id },
      });
    });
  }
}
