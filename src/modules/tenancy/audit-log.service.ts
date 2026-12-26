import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { Database } from '../../platform/database/database.js';
import type { AuthContext } from '../auth/auth-context.js';
import type {
  AuditCategory,
  AuditEntryDto,
  AuditPageDto,
  ListAuditQueryDto,
} from './dto/audit-log.dto.js';

/** Action-name prefixes (or exact names) for each category on the audit log screen. */
const CATEGORY_PATTERNS: Record<AuditCategory, string[]> = {
  access: ['auth.%', 'password.%', 'session.%'],
  staff: ['staff.%', 'invite.%', 'privilege_escalation_denied', 'business.%'],
  catalogue: ['product.%', 'catalogue.%', 'supplier.%', 'purchase_order.%'],
  stock: ['stock.%', 'count.%', 'sync.%'],
  other: ['alert.%', 'push.%', 'report.%', 'device.%'],
};

type Detail = string | number | boolean | null;

/**
 * The business's audit log, newest first (owner and admin). Rows are read under the business's
 * row-level security, so another business's records can never appear. Names are joined from the
 * people of the same business; metadata only ever holds ids, field names, counts and reasons.
 */
@Injectable()
export class AuditLogService {
  constructor(private readonly db: Database) {}

  async list(auth: AuthContext, q: ListAuditQueryDto): Promise<AuditPageDto> {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 50;
    const patterns = q.category === undefined ? undefined : CATEGORY_PATTERNS[q.category];

    return this.db.withBusiness(auth.businessId, async (trx) => {
      let base = trx.selectFrom('audit_log as l');
      if (patterns !== undefined) {
        base = base.where((eb) => eb.or(patterns.map((p) => eb('l.action', 'like', p))));
      }
      const countRow = await base.select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow();
      const rows = await base
        .leftJoin('app_user as a', 'a.id', 'l.actor_user_id')
        .leftJoin('app_user as t', 't.id', 'l.target_user_id')
        .select([
          'l.id',
          'l.created_at',
          'l.action',
          'l.outcome',
          'l.metadata',
          'l.actor_user_id',
          'l.target_user_id',
          'a.display_name as actor_name',
          't.display_name as target_name',
        ])
        .orderBy('l.created_at', 'desc')
        .orderBy('l.id', 'desc')
        .limit(pageSize)
        .offset((page - 1) * pageSize)
        .execute();

      const entries: AuditEntryDto[] = rows.map((r) => ({
        id: r.id,
        at: r.created_at.toISOString(),
        action: r.action,
        outcome: r.outcome,
        actor:
          r.actor_user_id === null
            ? null
            : { id: r.actor_user_id, name: r.actor_name ?? 'Unknown' },
        target:
          r.target_user_id === null
            ? null
            : { id: r.target_user_id, name: r.target_name ?? 'Unknown' },
        details: scalarDetails(r.metadata),
      }));
      return { entries, page, pageSize, total: Number(countRow.n) };
    });
  }
}

/** Only flat scalar values are passed on (the audit writer stores nothing else, but be strict). */
function scalarDetails(metadata: unknown): Record<string, Detail> {
  const out: Record<string, Detail> = {};
  if (metadata === null || typeof metadata !== 'object') return out;
  for (const [k, v] of Object.entries(metadata as Record<string, unknown>)) {
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}
