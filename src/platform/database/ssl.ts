import type { ConnectionOptions } from 'node:tls';
import type { AppConfig } from '../config/config.js';

/**
 * The TLS option for every database connection (API, worker, migrations, operator command).
 * `require` encrypts without checking who answered; it is refused in staging and production.
 * `verify-full` checks the certificate chain and the host name, against the system's roots or
 * against DATABASE_SSL_CA when the provider signs with its own authority.
 */
export function databaseSsl(
  config: Pick<AppConfig['database'], 'ssl' | 'sslCa'>,
): false | ConnectionOptions {
  if (config.ssl === 'disable') return false;
  if (config.ssl === 'require') return { rejectUnauthorized: false };
  return {
    rejectUnauthorized: true,
    ...(config.sslCa === undefined ? {} : { ca: config.sslCa }),
  };
}
