import type { Logger } from 'pino';
import type { JobSummary } from './modules/alerts/alerts.job.js';

/**
 * Runs `job` every `intervalMs`, never two passes at once in this process, and stops cleanly. A
 * pass that throws is logged and the next one still happens. (Across processes the database
 * locks keep passes from overlapping on a business.)
 */
export class AlertsScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly job: { runOnce(): Promise<JobSummary> },
    private readonly intervalMs: number,
    private readonly logger: Pick<Logger, 'info' | 'error'>,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.pass().finally(() => {
        this.running = undefined;
        this.schedule(this.intervalMs);
      });
    }, delay);
  }

  private async pass(): Promise<void> {
    try {
      const summary = await this.job.runOnce();
      this.logger.info({ event: 'alerts_job_done', summary }, 'alerts pass finished');
    } catch (err) {
      this.logger.error(
        { event: 'alerts_job_failed', error: err instanceof Error ? err.name : 'unknown' },
        'alerts pass failed',
      );
    }
  }

  /** Stops scheduling and waits for a pass that is already running. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.running;
  }
}
