import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import {
  MAX_DELIVERY_ATTEMPTS,
  PUSH_PORT,
  retryDelayMs,
  sendWithTimeout,
  type PushOutcome,
  type PushPort,
} from './push/push.port.js';
import type { ApplyResult } from './alerts.service.js';

/** How long a worker owns a claimed delivery before another worker may take it over. */
const CLAIM_LEASE_MS = 60_000;
const BATCH = 50;

export interface DeliveryTally {
  sent: number;
  retried: number;
  dead: number;
  gone: number;
  skipped: number;
}

/**
 * The deduplication key (D-065): one notice per (business, product, local day), where the day is
 * the calendar day in the business timezone. A product with several active reasons (low stock and
 * one or more expiring batches) is ONE item, so it gets ONE notice that day whose body lists every
 * reason that was active when it was made; a reason that appears later the same day is visible in
 * the app but does not send a second push. The key is a unique constraint in the database, so it
 * holds across repeated runs, concurrent workers and restarts.
 */
export function noticeKey(businessId: string, productId: string, localDay: string): string {
  return `${businessId}:${productId}:${localDay}`;
}

export function composeNotice(messages: readonly string[]): { title: string; body: string } {
  const body = messages.join('; ');
  return {
    title: messages.length > 1 ? 'Stock alerts' : 'Stock alert',
    body: body.length <= 500 ? body : `${body.slice(0, 497)}...`,
  };
}

@Injectable()
export class PushDeliveryService {
  private readonly logger = new Logger(PushDeliveryService.name);

  constructor(
    private readonly db: Database,
    @Inject(PUSH_PORT) private readonly port: PushPort,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get configured(): boolean {
    return this.port.configured;
  }

  /**
   * Makes the day's notice for each product that has active alerts, and one pending delivery per
   * active subscription. Runs in the caller's transaction (under the business lock). Does nothing
   * when no provider is configured or nobody has subscribed, so no day's push is used up by a
   * notice that could not be sent.
   */
  async plan(trx: Tx, businessId: string, applied: ApplyResult, now: Date): Promise<number> {
    if (!this.port.configured || applied.active.length === 0) return 0;
    const subs = await trx
      .selectFrom('push_subscription as s')
      .innerJoin('app_user as u', (j) =>
        j.onRef('u.id', '=', 's.user_id').onRef('u.business_id', '=', 's.business_id'),
      )
      .select('s.id')
      .where('s.revoked_at', 'is', null)
      .where('u.status', '=', 'active')
      .execute();
    if (subs.length === 0) return 0;
    const byProduct = new Map<string, ApplyResult['active']>();
    for (const a of applied.active) {
      const list = byProduct.get(a.productId) ?? [];
      list.push(a);
      byProduct.set(a.productId, list);
    }
    let made = 0;
    for (const [productId, alerts] of byProduct) {
      const { title, body } = composeNotice(alerts.map((a) => a.message));
      const notice = await trx
        .insertInto('push_notice')
        .values({
          business_id: businessId,
          product_id: productId,
          local_day: applied.today,
          reasons: JSON.stringify(alerts.map((a) => a.conditionKey).sort()),
          title,
          body,
          created_at: now,
        })
        .onConflict((oc) => oc.columns(['business_id', 'product_id', 'local_day']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (notice === undefined) continue; // already notified today
      made += 1;
      await trx
        .insertInto('push_delivery')
        .values(
          subs.map((s) => ({
            business_id: businessId,
            notice_id: notice.id,
            subscription_id: s.id,
            next_attempt_at: now,
            created_at: now,
          })),
        )
        .execute();
    }
    return made;
  }

  /** Sends what is due for one business. Safe to run from several workers at once. */
  async deliverDue(businessId: string): Promise<DeliveryTally> {
    const tally: DeliveryTally = { sent: 0, retried: 0, dead: 0, gone: 0, skipped: 0 };
    if (!this.port.configured) return tally;
    const claimed = await this.claim(businessId);
    for (const c of claimed) {
      if (c.revoked) {
        await this.db.withBusiness(businessId, (trx) =>
          trx
            .updateTable('push_delivery')
            .set({ status: 'skipped', locked_until: null, last_error: 'subscription_revoked' })
            .where('id', '=', c.id)
            .execute(),
        );
        tally.skipped += 1;
        continue;
      }
      const outcome = await sendWithTimeout(
        this.port,
        { endpoint: c.endpoint, p256dh: c.p256dh, auth: c.auth },
        { title: c.title, body: c.body, tag: c.productId },
        this.config.push.timeoutMs,
      );
      await this.finish(businessId, c.id, c.subscriptionId, c.attempt, outcome, tally);
    }
    return tally;
  }

  private async claim(businessId: string) {
    const now = this.clock.now();
    return this.db.withBusiness(businessId, async (trx) => {
      // SKIP LOCKED: a second worker passes over rows the first has locked, so each delivery goes
      // to exactly one worker. The lease lets a crashed worker's rows be taken over later.
      const due = await trx
        .selectFrom('push_delivery')
        .select('id')
        .where((eb) =>
          eb.or([
            eb.and([eb('status', '=', 'pending'), eb('next_attempt_at', '<=', now)]),
            eb.and([eb('status', '=', 'sending'), eb('locked_until', '<', now)]),
          ]),
        )
        .orderBy('next_attempt_at')
        .orderBy('id')
        .limit(BATCH)
        .forUpdate()
        .skipLocked()
        .execute();
      if (due.length === 0) return [];
      const ids = due.map((d) => d.id);
      await trx
        .updateTable('push_delivery')
        .set((eb) => ({
          status: 'sending',
          locked_until: new Date(now.getTime() + CLAIM_LEASE_MS),
          attempts: eb('attempts', '+', 1),
        }))
        .where('id', 'in', ids)
        .execute();
      const rows = await trx
        .selectFrom('push_delivery as d')
        .innerJoin('push_notice as n', 'n.id', 'd.notice_id')
        .innerJoin('push_subscription as s', 's.id', 'd.subscription_id')
        .select([
          'd.id',
          'd.attempts',
          'd.subscription_id',
          'n.product_id',
          'n.title',
          'n.body',
          's.endpoint',
          's.p256dh',
          's.auth',
          's.revoked_at',
        ])
        .where('d.id', 'in', ids)
        .orderBy('d.next_attempt_at')
        .orderBy('d.id')
        .execute();
      return rows.map((r) => ({
        id: r.id,
        attempt: r.attempts,
        subscriptionId: r.subscription_id,
        productId: r.product_id,
        title: r.title,
        body: r.body,
        endpoint: r.endpoint,
        p256dh: r.p256dh,
        auth: r.auth,
        revoked: r.revoked_at !== null,
      }));
    });
  }

  private async finish(
    businessId: string,
    deliveryId: string,
    subscriptionId: string,
    attempt: number,
    outcome: PushOutcome,
    tally: DeliveryTally,
  ): Promise<void> {
    const now = this.clock.now();
    await this.db.withBusiness(businessId, async (trx) => {
      await trx
        .insertInto('push_delivery_attempt')
        .values({
          business_id: businessId,
          delivery_id: deliveryId,
          attempt_no: attempt,
          attempted_at: now,
          outcome: outcome.kind,
          status_code: outcome.kind === 'sent' ? null : (outcome.statusCode ?? null),
          error_class: outcome.kind === 'sent' ? null : outcome.errorClass,
        })
        .onConflict((oc) => oc.columns(['delivery_id', 'attempt_no']).doNothing())
        .execute();
      if (outcome.kind === 'sent') {
        await trx
          .updateTable('push_delivery')
          .set({ status: 'sent', sent_at: now, locked_until: null, last_error: null })
          .where('id', '=', deliveryId)
          .execute();
        tally.sent += 1;
        return;
      }
      if (outcome.kind === 'retry' && attempt < MAX_DELIVERY_ATTEMPTS) {
        await trx
          .updateTable('push_delivery')
          .set({
            status: 'pending',
            locked_until: null,
            next_attempt_at: new Date(now.getTime() + retryDelayMs(attempt)),
            last_error: outcome.errorClass,
          })
          .where('id', '=', deliveryId)
          .execute();
        tally.retried += 1;
        this.logger.warn({
          event: 'push_retry',
          deliveryId,
          attempt,
          errorClass: outcome.errorClass,
        });
        return;
      }
      const reason =
        outcome.kind === 'retry' ? `retries_exhausted:${outcome.errorClass}` : outcome.errorClass;
      await trx
        .updateTable('push_delivery')
        .set({ status: 'dead', locked_until: null, last_error: reason.slice(0, 200) })
        .where('id', '=', deliveryId)
        .execute();
      tally.dead += 1;
      if (outcome.kind === 'gone') {
        tally.gone += 1;
        await trx
          .updateTable('push_subscription')
          .set({ revoked_at: now, revoked_reason: 'gone' })
          .where('id', '=', subscriptionId)
          .where('revoked_at', 'is', null)
          .execute();
        await trx
          .updateTable('push_delivery')
          .set({ status: 'skipped', locked_until: null, last_error: 'subscription_gone' })
          .where('subscription_id', '=', subscriptionId)
          .where('status', 'in', ['pending', 'sending'])
          .execute();
      }
      this.logger.warn({
        event: 'push_dead',
        deliveryId,
        attempt,
        outcome: outcome.kind,
        errorClass: outcome.errorClass,
      });
    });
  }
}
