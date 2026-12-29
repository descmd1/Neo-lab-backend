import { AlertsScheduler, RETENTION_INTERVAL_MS } from './alerts-scheduler.js';
import { createApp } from './bootstrap.js';
import { DeviceRecordRetention } from './modules/tenancy/device-record-retention.js';
import { ConfigError, describeConfig, parseConfig } from './platform/config/env.schema.js';
import { assertDeploymentRequirements } from './platform/config/deployment-requirements.js';
import { logStartupWarnings } from './platform/config/startup-warnings.js';
import { createRootLogger } from './platform/logging/logger.js';

async function main(): Promise<void> {
  let config;
  try {
    config = parseConfig(process.env);
    // API process only (the worker and the CLI tools share parseConfig but do not serve clients)
    assertDeploymentRequirements(config, process.env);
  } catch (err) {
    // ConfigError messages name variables and rules only, never values
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid configuration'}\n`);
    process.exit(1);
  }

  const logger = createRootLogger(config.logLevel);
  logStartupWarnings(logger, config); // advice only (staging and production); never prevents startup
  const app = await createApp(config, { logger });
  await app.listen({ host: config.host, port: config.port });
  // the API cleans up too, so discard details expire even where no worker is running (D-079)
  const retention = new AlertsScheduler(
    app.get(DeviceRecordRetention),
    RETENTION_INTERVAL_MS,
    logger,
    'device_retention',
  );
  retention.start();
  const stopRetention = (): void => void retention.stop();
  process.once('SIGTERM', stopRetention);
  process.once('SIGINT', stopRetention);
  logger.info({ config: describeConfig(config) }, 'server started');
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : 'unknown'}\n`);
  process.exit(1);
});
