import type { Logger } from 'pino';

import { isPgError } from './platform/http/errors.js';

/** How often the 90-day cleanup of discard details runs (D-079). */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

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
    private readonly job: { runOnce(): Promise<unknown> },
    private readonly intervalMs: number,
    private readonly logger: Pick<Logger, 'info' | 'error'>,
    /** names the job in the log events */
    private readonly name = 'alerts',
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
      const failed = (summary as { failed?: number } | undefined)?.failed ?? 0;
      if (failed > 0) {
        this.logger.error(
          { event: `${this.name}_job_incomplete`, summary },
          `${this.name} pass failed for ${failed} businesses`,
        );
      } else {
        this.logger.info({ event: `${this.name}_job_done`, summary }, `${this.name} pass finished`);
      }
    } catch (err) {
      this.logger.error(
        {
          event: `${this.name}_job_failed`,
          error: err instanceof Error ? err.name : 'unknown',
          // the SQLSTATE says why (42501 is missing permission) without any data
          code: isPgError(err) ? err.code : undefined,
        },
        `${this.name} pass failed`,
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
