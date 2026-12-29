import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { Database } from '../../platform/database/database.js';
import { isPgError } from '../../platform/http/errors.js';

export interface RetentionSummary {
  businesses: number;
  failed: number;
  deleted: number;
}

/**
 * Deletes discard details past their 90 days (D-079), one business at a time under row-level
 * security. The database itself refuses to delete a row that has not expired. The audit log
 * summaries are never touched. Safe to run again and from several processes at once.
 */
@Injectable()
export class DeviceRecordRetention {
  private readonly logger = new Logger(DeviceRecordRetention.name);

  constructor(private readonly db: Database) {}

  async runOnce(): Promise<RetentionSummary> {
    const summary: RetentionSummary = { businesses: 0, failed: 0, deleted: 0 };
    for (const businessId of await this.db.listBusinessIds()) {
      summary.businesses += 1;
      try {
        const result = await this.db.withBusiness(businessId, async (trx) => {
          // a business whose rows are locked is left for the next pass, not waited for
          await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
          // the database's clock, the same one the delete guard uses: a fast application clock
          // must not select a row the database still considers unexpired
          return trx
            .deleteFrom('device_discard_record')
            .where('expires_at', '<=', sql<Date>`now()`)
            .executeTakeFirst();
        });
        summary.deleted += Number(result.numDeletedRows);
      } catch (err) {
        summary.failed += 1;
        this.logger.error({
          event: 'device_retention_business_failed',
          businessId,
          error: err instanceof Error ? err.name : 'unknown',
          code: isPgError(err) ? err.code : undefined,
        });
      }
    }
    return summary;
  }
}
