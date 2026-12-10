import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { AuditService } from '../auth/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import type { AlertCondition } from '../inventory/domain/alert-conditions.js';
import type { Alert, AlertStatus } from '../inventory/domain/contract.js';
import { InventoryService } from '../inventory/inventory.service.js';

export interface ApplyResult {
  created: number;
  updated: number;
  resolved: number;
  /** the unresolved alerts after applying, used to plan pushes */
  active: { id: string; productId: string; conditionKey: string; message: string }[];
  timezone: string;
  today: string;
}

/**
 * Pure transition rule for one user's state on one alert. `open` means no row. Repeating the state
 * you already have is accepted and changes nothing (safe to retry); a dismissed alert cannot be
 * turned back into "read" (it stays dismissed until its condition clears and returns as a new
 * alert).
 */
export function nextAlertStatus(
  current: AlertStatus,
  requested: 'read' | 'dismissed',
): { status: AlertStatus; changed: boolean } | 'invalid' {
  if (current === requested) return { status: current, changed: false };
  if (current === 'dismissed') return 'invalid';
  return { status: requested, changed: true };
}

/** Lock key: one evaluation per business at a time, across every process. */
const lockKey = (businessId: string): string => `alerts:${businessId}`;

@Injectable()
export class AlertsService {
  constructor(
    private readonly db: Database,
    private readonly inventory: InventoryService,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Waits for the business's alert lock (held until the transaction ends). */
  private async lock(trx: Tx, businessId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(businessId)}, 0))`.execute(
      trx,
    );
  }

  /** Takes the lock only if nobody else holds it; false means another worker is already on it. */
  async tryLock(trx: Tx, businessId: string): Promise<boolean> {
    const r = await sql<{
      ok: boolean;
    }>`select pg_try_advisory_xact_lock(hashtextextended(${lockKey(businessId)}, 0)) as ok`.execute(
      trx,
    );
    return r.rows[0]?.ok === true;
  }

  /**
   * Brings the stored alerts into line with the conditions that hold now: a condition that is new
   * gets an alert, one that still holds is refreshed, one that has cleared is resolved (stamped,
   * never deleted). Idempotent. Call under the business lock, inside `trx`.
   */
  async apply(trx: Tx, businessId: string, now: Date): Promise<ApplyResult> {
    const { conditions, timezone, today } = await this.inventory.alertConditions(
      trx,
      businessId,
      now,
    );
    const active = await trx
      .selectFrom('alert')
      .select(['id', 'condition_key', 'message', 'product_id'])
      .where('resolved_at', 'is', null)
      .execute();
    const have = new Map(active.map((a) => [a.condition_key, a]));
    const holding = new Set(conditions.map((c) => c.key));
    let created = 0;
    let updated = 0;
    let resolved = 0;
    for (const c of conditions) {
      const existing = have.get(c.key);
      if (existing === undefined) {
        const row = await trx
          .insertInto('alert')
          .values(this.row(businessId, c, now))
          .onConflict((oc) =>
            oc
              .columns(['business_id', 'condition_key'])
              .where('resolved_at', 'is', null)
              .doNothing(),
          )
          .returning('id')
          .executeTakeFirst();
        if (row !== undefined) created += 1;
      } else {
        await trx
          .updateTable('alert')
          .set({
            message: c.message,
            last_seen_at: sql<Date>`greatest(last_seen_at, ${now})`,
          })
          .where('id', '=', existing.id)
          .execute();
        if (existing.message !== c.message) updated += 1;
      }
    }
    for (const a of active) {
      if (holding.has(a.condition_key)) continue;
      await trx
        .updateTable('alert')
        .set({
          resolved_at: sql<Date>`greatest(last_seen_at, ${now})`,
          last_seen_at: sql<Date>`greatest(last_seen_at, ${now})`,
        })
        .where('id', '=', a.id)
        .where('resolved_at', 'is', null)
        .execute();
      resolved += 1;
    }
    const after = await trx
      .selectFrom('alert')
      .select(['id', 'product_id', 'condition_key', 'message'])
      .where('resolved_at', 'is', null)
      .orderBy('first_seen_at')
      .orderBy('id')
      .execute();
    return {
      created,
      updated,
      resolved,
      timezone,
      today,
      active: after.map((a) => ({
        id: a.id,
        productId: a.product_id,
        conditionKey: a.condition_key,
        message: a.message,
      })),
    };
  }

  private row(businessId: string, c: AlertCondition, now: Date) {
    return {
      business_id: businessId,
      kind: c.kind,
      product_id: c.productId,
      batch_id: c.batchId ?? null,
      condition_key: c.key,
      message: c.message,
      first_seen_at: now,
      last_seen_at: now,
    };
  }

  /** GET /alerts: the alerts that hold now, with the caller's own state. */
  async list(auth: AuthContext, includeDismissed: boolean): Promise<Alert[]> {
    const now = this.clock.now();
    return this.db.withBusiness(auth.businessId, async (trx) => {
      await this.lock(trx, auth.businessId);
      await this.apply(trx, auth.businessId, now);
      const rows = await trx
        .selectFrom('alert as a')
        .leftJoin('alert_user_state as s', (j) =>
          j.onRef('s.alert_id', '=', 'a.id').on('s.user_id', '=', auth.userId),
        )
        .select([
          'a.id',
          'a.kind',
          'a.product_id',
          'a.batch_id',
          'a.message',
          'a.first_seen_at',
          's.status',
        ])
        .where('a.resolved_at', 'is', null)
        .orderBy('a.first_seen_at')
        .orderBy('a.id')
        .execute();
      return rows
        .map((r): Alert => ({
          id: r.id,
          kind: r.kind,
          productId: r.product_id,
          ...(r.batch_id === null ? {} : { batchId: r.batch_id }),
          message: r.message,
          createdAt: new Date(r.first_seen_at).toISOString(),
          status: r.status ?? 'open',
        }))
        .filter((a) => includeDismissed || a.status !== 'dismissed');
    });
  }

  /** PATCH /alerts/:id: the caller marks one alert read or dismissed. */
  async setStatus(
    auth: AuthContext,
    alertId: string,
    requested: 'read' | 'dismissed',
  ): Promise<Alert> {
    const now = this.clock.now();
    return this.db.withBusiness(auth.businessId, async (trx) => {
      // row-level security hides other businesses' alerts, so an unknown id and a foreign id are
      // the same 404. The row lock makes two concurrent changes to one alert take turns.
      const alert = await trx
        .selectFrom('alert')
        .selectAll()
        .where('id', '=', alertId)
        .forUpdate()
        .executeTakeFirst();
      if (alert === undefined) throw new ApiException('not_found', 'Alert not found.');
      const mine = await trx
        .selectFrom('alert_user_state')
        .select('status')
        .where('alert_id', '=', alertId)
        .where('user_id', '=', auth.userId)
        .executeTakeFirst();
      const current: AlertStatus = mine?.status ?? 'open';
      const next = nextAlertStatus(current, requested);
      if (next === 'invalid') {
        throw new ApiException('conflict', 'A dismissed alert cannot be marked as read.');
      }
      if (next.changed) {
        await trx
          .insertInto('alert_user_state')
          .values({
            business_id: auth.businessId,
            alert_id: alertId,
            user_id: auth.userId,
            status: requested,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['alert_id', 'user_id']).doUpdateSet({ status: requested, updated_at: now }),
          )
          .execute();
        await this.audit.record(trx, {
          businessId: auth.businessId,
          actorUserId: auth.userId,
          action: requested === 'read' ? 'alert.read' : 'alert.dismissed',
          outcome: 'success',
          metadata: { alertId, kind: alert.kind, productId: alert.product_id },
        });
      }
      return {
        id: alert.id,
        kind: alert.kind,
        productId: alert.product_id,
        ...(alert.batch_id === null ? {} : { batchId: alert.batch_id }),
        message: alert.message,
        createdAt: new Date(alert.first_seen_at).toISOString(),
        status: next.status,
      };
    });
  }
}
