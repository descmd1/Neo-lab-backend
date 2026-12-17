import { createApp } from './bootstrap.js';
import { ConfigError, describeConfig, parseConfig } from './platform/config/env.schema.js';
import { logStartupWarnings } from './platform/config/startup-warnings.js';
import { createRootLogger } from './platform/logging/logger.js';

async function main(): Promise<void> {
  let config;
  try {
    config = parseConfig(process.env);
  } catch (err) {
    // ConfigError messages name variables and rules only, never values
    process.stderr.write(`${err instanceof ConfigError ? err.message : 'Invalid configuration'}\n`);
    process.exit(1);
  }

  const logger = createRootLogger(config.logLevel);
  logStartupWarnings(logger, config); // advice only (staging and production); never prevents startup
  const app = await createApp(config, { logger });
  await app.listen({ host: config.host, port: config.port });
  logger.info({ config: describeConfig(config) }, 'server started');
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : 'unknown'}\n`);
  process.exit(1);
});
