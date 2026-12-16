import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import type { Tx } from '../../platform/database/database.js';

export type OperatorWebAction =
  | 'operator.session_login'
  | 'operator.session_login_refused'
  | 'operator.mfa_enrolled'
  | 'operator.mfa_verified'
  | 'operator.mfa_refused'
  | 'operator.session_logout'
  | 'operator.sessions_revoked'
  | 'operator.password_changed'
  | 'operator.registration_invite_created'
  | 'operator.registration_invite_revoked';

/**
 * Operator audit rows for session-authenticated actions (D-071). They are written in the SAME transaction
 * as the action, so if the audit row cannot be stored the action does not happen. They are not signed
 * (the application holds no operator key); the signed rows of the command-line operations are unchanged.
 * Metadata holds ids, emails and times only: never a password, code, token or secret.
 */
@Injectable()
export class OperatorAuditService {
  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  async record(
    trx: Tx,
    entry: {
      operatorId: string;
      action: OperatorWebAction;
      outcome: 'success' | 'refused';
      reason: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    await trx
      .insertInto('operator_audit')
      .values({
        created_at: this.clock.now(),
        operator: 'operator-api',
        action: entry.action,
        reason: entry.reason,
        metadata: entry.metadata ?? {},
        operator_id: entry.operatorId,
        outcome: entry.outcome,
      })
      .execute();
  }
}
