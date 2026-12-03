import { z } from 'zod';

export const APP_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const databaseUrl = z
  .string()
  .min(1)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'postgres:' || u.protocol === 'postgresql:') && u.pathname.length > 1;
    } catch {
      return false;
    }
  }, 'must be a postgres:// URL that names a database');

const intFromString = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const baseSchema = z.object({
  APP_ENV: z.enum(APP_ENVS),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: intFromString(1, 65535).default(3000),
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  DATABASE_URL: databaseUrl,
  DATABASE_POOL_MAX: intFromString(1, 100).default(10),
  DATABASE_SSL: z.enum(['disable', 'require', 'verify-full']).optional(),
  DATABASE_CONNECT_TIMEOUT_MS: intFromString(100, 60_000).default(5000),
  READINESS_TIMEOUT_MS: intFromString(100, 30_000).default(2000),
  CORS_ORIGINS: z.string().default(''),
  BODY_LIMIT_BYTES: intFromString(1024, 50 * 1024 * 1024).default(1024 * 1024),
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  ENABLE_API_DOCS: z.enum(['true', 'false']).optional(),
  MIGRATIONS_DIR: z.string().min(1).optional(),
});

export interface AppConfig {
  appEnv: AppEnv;
  isProductionLike: boolean;
  host: string;
  port: number;
  logLevel: (typeof LOG_LEVELS)[number];
  database: {
    url: string;
    name: string;
    poolMax: number;
    ssl: 'disable' | 'require' | 'verify-full';
    connectTimeoutMs: number;
  };
  readinessTimeoutMs: number;
  corsOrigins: string[];
  bodyLimitBytes: number;
  trustProxy: boolean;
  apiDocsEnabled: boolean;
  migrationsDir: string | undefined;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Parses and cross-validates environment variables. Messages name variables and rules only:
 * they never echo values, so a malformed DATABASE_URL cannot leak its password into logs.
 */
export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = baseSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const e = parsed.data;
  const problems: string[] = [];
  const productionLike = e.APP_ENV === 'production' || e.APP_ENV === 'staging';

  const url = new URL(e.DATABASE_URL);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  const corsOrigins = e.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (e.APP_ENV === 'test' && !/test/i.test(dbName)) {
    problems.push('DATABASE_URL: in APP_ENV=test the database name must contain "test"');
  }
  if (e.APP_ENV === 'development' && !LOCAL_HOSTS.has(url.hostname)) {
    problems.push('DATABASE_URL: in APP_ENV=development the database host must be local');
  }
  if (productionLike) {
    if (e.DATABASE_SSL === undefined) {
      problems.push('DATABASE_SSL: required in staging and production');
    } else if (e.DATABASE_SSL === 'disable') {
      problems.push('DATABASE_SSL: must not be "disable" in staging and production');
    }
    if (/test/i.test(dbName)) {
      problems.push('DATABASE_URL: staging/production must not point at a database named "test"');
    }
    if (corsOrigins.includes('*')) {
      problems.push('CORS_ORIGINS: wildcard "*" is not allowed in staging and production');
    }
    if (e.LOG_LEVEL === 'trace' || e.LOG_LEVEL === 'debug') {
      problems.push('LOG_LEVEL: debug/trace is not allowed in staging and production');
    }
  }
  for (const o of corsOrigins) {
    if (o !== '*' && !/^https?:\/\/[^/\s]+$/.test(o)) {
      problems.push('CORS_ORIGINS: each origin must look like https://host[:port] (no path)');
      break;
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);

  return {
    appEnv: e.APP_ENV,
    isProductionLike: productionLike,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL ?? (e.APP_ENV === 'test' ? 'silent' : 'info'),
    database: {
      url: e.DATABASE_URL,
      name: dbName,
      poolMax: e.DATABASE_POOL_MAX,
      ssl: e.DATABASE_SSL ?? 'disable',
      connectTimeoutMs: e.DATABASE_CONNECT_TIMEOUT_MS,
    },
    readinessTimeoutMs: e.READINESS_TIMEOUT_MS,
    corsOrigins,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    trustProxy: e.TRUST_PROXY,
    apiDocsEnabled:
      e.ENABLE_API_DOCS === undefined ? !productionLike : e.ENABLE_API_DOCS === 'true',
    migrationsDir: e.MIGRATIONS_DIR,
  };
}

/** Safe-to-log view of the config: no connection string, no credentials. */
export function describeConfig(c: AppConfig): Record<string, unknown> {
  return {
    appEnv: c.appEnv,
    host: c.host,
    port: c.port,
    logLevel: c.logLevel,
    database: { name: c.database.name, poolMax: c.database.poolMax, ssl: c.database.ssl },
    corsOrigins: c.corsOrigins,
    apiDocsEnabled: c.apiDocsEnabled,
  };
}
