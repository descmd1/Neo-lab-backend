import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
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

  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<RetentionSummary> {
    const summary: RetentionSummary = { businesses: 0, failed: 0, deleted: 0 };
    for (const businessId of await this.db.listBusinessIds()) {
      summary.businesses += 1;
      try {
        const result = await this.db.withBusiness(businessId, (trx) =>
          trx
            .deleteFrom('device_discard_record')
            .where('expires_at', '<=', this.clock.now())
            .executeTakeFirst(),
        );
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
