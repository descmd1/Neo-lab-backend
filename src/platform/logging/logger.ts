import { pino, type Logger, type LoggerOptions } from 'pino';
import type { LoggerService } from '@nestjs/common';
import { requestContext } from './request-context.js';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.password_hash',
  '*.temporary_password_hash',
  '*.passwordHash',
  '*.token',
  '*.refreshToken',
  '*.accessToken',
  '*.databaseUrl',
  '*.DATABASE_URL',
];

export function createRootLogger(level: string, destination?: NodeJS.WritableStream): Logger {
  const options: LoggerOptions = {
    level,
    base: { service: 'afro-inventory-backend' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    // attaches the correlation id to every line written while a request is in flight
    mixin: () => {
      const store = requestContext.getStore();
      if (store === undefined) return {};
      return {
        requestId: store.requestId,
        ...(store.businessId === undefined ? {} : { businessId: store.businessId }),
        ...(store.userId === undefined ? {} : { userId: store.userId }),
      };
    },
    formatters: { level: (label) => ({ level: label }) },
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}

/** Adapts pino to the Nest LoggerService so framework and application logs share one format. */
export class NestPinoLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...rest: unknown[]): void {
    this.logger.info(this.fields(rest), this.text(message));
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.logger.error(this.fields(rest), this.text(message));
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.logger.warn(this.fields(rest), this.text(message));
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.logger.debug(this.fields(rest), this.text(message));
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.logger.trace(this.fields(rest), this.text(message));
  }

  private text(message: unknown): string {
    return typeof message === 'string' ? message : JSON.stringify(message);
  }

  // Nest passes the context name (and, for errors, a stack string) as trailing args.
  // Only a short context name is kept; stack strings are dropped from framework-level calls.
  private fields(rest: unknown[]): Record<string, unknown> {
    const last = rest.at(-1);
    return typeof last === 'string' && last.length <= 64 && !last.includes('\n')
      ? { context: last }
      : {};
  }
}
