import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database } from '../../platform/database/database.js';
import { isPgError } from '../../platform/http/errors.js';
import { AlertsService } from './alerts.service.js';
import { PushDeliveryService, type DeliveryTally } from './push-delivery.service.js';

export interface JobSummary {
  businesses: number;
  skippedBusy: number;
  failed: number;
  alertsCreated: number;
  alertsResolved: number;
  noticesMade: number;
  delivery: DeliveryTally;
}

/**
 * One pass of the scheduled work (D-065): for every business, evaluate the alert rules against the
 * replayed stock state, store the alerts, make the day's push notices, then send what is due.
 * Everything is idempotent, so running it again, twice at once, or after a crash is safe:
 *  - one evaluation per business at a time (a transaction-level advisory lock; a worker that does
 *    not get it moves on, the one that has it does the work);
 *  - alerts are keyed by condition, notices by (business, product, local day), deliveries by
 *    (notice, subscription), all unique in the database;
 *  - deliveries are claimed with FOR UPDATE SKIP LOCKED and a lease.
 * One business failing never stops the others.
 */
@Injectable()
export class AlertsJob {
  private readonly logger = new Logger(AlertsJob.name);

  constructor(
    private readonly db: Database,
    private readonly alerts: AlertsService,
    private readonly delivery: PushDeliveryService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async runOnce(): Promise<JobSummary> {
    const summary: JobSummary = {
      businesses: 0,
      skippedBusy: 0,
      failed: 0,
      alertsCreated: 0,
      alertsResolved: 0,
      noticesMade: 0,
      delivery: { sent: 0, retried: 0, dead: 0, gone: 0, skipped: 0 },
    };
    const ids = await this.db.listBusinessIds();
    for (const businessId of ids) {
      summary.businesses += 1;
      try {
        const now = this.clock.now();
        const evaluated = await this.db.withBusiness(businessId, async (trx) => {
          if (!(await this.alerts.tryLock(trx, businessId))) return undefined;
          const applied = await this.alerts.apply(trx, businessId, now);
          const notices = await this.delivery.plan(trx, businessId, applied, now);
          return { applied, notices };
        });
        if (evaluated === undefined) {
          summary.skippedBusy += 1;
        } else {
          summary.alertsCreated += evaluated.applied.created;
          summary.alertsResolved += evaluated.applied.resolved;
          summary.noticesMade += evaluated.notices;
        }
        const tally = await this.delivery.deliverDue(businessId);
        summary.delivery.sent += tally.sent;
        summary.delivery.retried += tally.retried;
        summary.delivery.dead += tally.dead;
        summary.delivery.gone += tally.gone;
        summary.delivery.skipped += tally.skipped;
      } catch (err) {
        summary.failed += 1;
        // the error class only: a message could carry SQL or data
        this.logger.error({
          event: 'alerts_job_business_failed',
          businessId,
          error: err instanceof Error ? err.name : 'unknown',
          code: isPgError(err) ? err.code : undefined,
        });
      }
    }
    if (!this.delivery.configured) {
      this.logger.log({ event: 'push_not_configured', note: 'alerts stored, no push sent' });
    }
    return summary;
  }
}
