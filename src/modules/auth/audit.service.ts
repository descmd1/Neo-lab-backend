import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { currentRequestId } from '../../platform/logging/request-context.js';

export type AuditAction =
  | 'business.registered'
  | 'auth.signed_in'
  | 'auth.sign_in_failed'
  | 'auth.signed_out'
  | 'product.created'
  | 'product.updated'
  | 'product.deleted'
  | 'product.units_replaced'
  | 'catalogue.bulk_added'
  | 'supplier.saved'
  | 'purchase_order.saved'
  | 'invite.created'
  | 'invite.revoked'
  | 'invite.accepted'
  | 'staff.updated'
  | 'staff.created'
  | 'staff.reset_code_issued'
  | 'staff.action_denied'
  | 'privilege_escalation_denied'
  | 'password.changed'
  | 'password.reset_completed'
  | 'session.refresh_reuse_detected'
  | 'sync.idempotency_conflict'
  | 'sync.void_denied'
  | 'sync.conflict_resolved'
  | 'stock.expired_allocation_approved'
  | 'alert.read'
  | 'alert.dismissed'
  | 'push.subscription_registered'
  | 'push.subscription_revoked'
  | 'report.exported'
  // DEF-028 count review (D-067)
  | 'count.review_submitted'
  | 'count.review_confirmed'
  | 'count.review_returned'
  | 'count.review_identity_denied'
  | 'count.review_idempotency_conflict'
  | 'count.review_confirm_denied'
  | 'count.review_return_denied'
  | 'device.changes_discarded'
  | 'device.discard_details_viewed'
  | 'device.discard_details_denied';

/** Ids, role names and flags only. Never a password, token, code, email or phone number. */
export type AuditMetadata = Record<string, string | number | boolean | null>;

export interface AuditEntry {
  businessId: string;
  actorUserId?: string | null;
  action: AuditAction;
  outcome: 'success' | 'denied';
  targetUserId?: string | null;
  metadata?: AuditMetadata;
}

/** Writes to the append-only audit_log. */
@Injectable()
export class AuditService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Records inside the caller's transaction (so it commits or rolls back with the change). */
  async record(trx: Tx, entry: AuditEntry): Promise<void> {
    await trx
      .insertInto('audit_log')
      .values({
        business_id: entry.businessId,
        actor_user_id: entry.actorUserId ?? null,
        action: entry.action,
        outcome: entry.outcome,
        target_user_id: entry.targetUserId ?? null,
        metadata: entry.metadata ?? {},
        request_id: currentRequestId() ?? null,
        created_at: this.clock.now(),
      })
      .execute();
  }

  /** Records in its own transaction, for outcomes whose main transaction is rolled back. */
  async recordStandalone(entry: AuditEntry): Promise<void> {
    await this.db.withBusiness(entry.businessId, (trx) => this.record(trx, entry));
  }
}
