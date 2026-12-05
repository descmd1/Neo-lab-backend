import type { AuthContext } from '../auth/auth-context.js';
import type { AuditService } from '../auth/audit.service.js';
import { ApiException } from '../../platform/http/errors.js';
import type { Tx } from '../../platform/database/database.js';
import type { Role } from '../auth/rbac/permissions.js';
import type { StaffDecision } from '../auth/rbac/staff-policy.js';

/**
 * Re-reads the caller inside the transaction that will act. The role in the request context was
 * loaded moments earlier; using the row read here (and locking it against a concurrent demotion)
 * closes the window in which a just-demoted manager could still act as one.
 */
export async function loadActor(trx: Tx, auth: AuthContext): Promise<{ id: string; role: Role }> {
  const actor = await trx
    .selectFrom('app_user')
    .select(['id', 'role', 'status'])
    .where('id', '=', auth.userId)
    .forShare()
    .executeTakeFirst();
  if (actor?.status !== 'active') throw new ApiException('unauthenticated');
  return { id: actor.id, role: actor.role };
}

/**
 * Records a refused staff action in the audit log (inside the caller's transaction, which the
 * caller then commits before answering 403, so the record survives).
 */
export async function recordDenial(
  audit: AuditService,
  trx: Tx,
  auth: AuthContext,
  actor: { id: string; role: Role },
  decision: Extract<StaffDecision, { allowed: false }>,
  context: { operation: string; targetUserId?: string; attemptedRole?: string },
): Promise<void> {
  await audit.record(trx, {
    businessId: auth.businessId,
    actorUserId: auth.userId,
    targetUserId: context.targetUserId ?? null,
    action: decision.escalation ? 'privilege_escalation_denied' : 'staff.action_denied',
    outcome: 'denied',
    metadata: {
      operation: context.operation,
      reason: decision.reason,
      actorRole: actor.role,
      attemptedRole: context.attemptedRole ?? null,
    },
  });
}
