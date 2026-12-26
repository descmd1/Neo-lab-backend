import { NestFactory } from '@nestjs/core';
import { AlertsScheduler, RETENTION_INTERVAL_MS } from './alerts-scheduler.js';
import { DeviceRecordRetention } from './modules/tenancy/device-record-retention.js';
import { WorkerModule } from './app.module.js';
import { AlertsJob } from './modules/alerts/alerts.job.js';
import { systemClock } from './platform/clock.js';
import { ConfigError, describeConfig, parseConfig } from './platform/config/env.schema.js';
import { createRootLogger, NestPinoLogger } from './platform/logging/logger.js';

/**
 * The second entrypoint (same image and code, `node dist/src/worker.js`): runs the scheduled alerts
 * job. Start any number of these; the database locks make them safe together.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid configuration'}\n`);
    process.exit(1);
  }
  const logger = createRootLogger(config.logLevel);
  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot(config, systemClock),
    { bufferLogs: true },
  );
  app.useLogger(new NestPinoLogger(logger));
  app.enableShutdownHooks();
  const scheduler = new AlertsScheduler(
    app.get(AlertsJob),
    config.alerts.intervalSeconds * 1000,
    logger,
  );
  scheduler.start();
  const retention = new AlertsScheduler(
    app.get(DeviceRecordRetention),
    RETENTION_INTERVAL_MS,
    logger,
    'device_retention',
  );
  retention.start();
  logger.info({ config: describeConfig(config) }, 'alerts worker started');
  const shutdown = (): void => {
    void Promise.all([scheduler.stop(), retention.stop()]).then(() => app.close());
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : 'unknown'}\n`);
  process.exit(1);
});
