import { randomBytes } from 'node:crypto';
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
  // PEM of the authority that signs the database certificate, if it is not a public one
  DATABASE_SSL_CA: z
    .string()
    .includes('BEGIN CERTIFICATE', { error: 'must be PEM text' })
    .optional(),
  DATABASE_CONNECT_TIMEOUT_MS: intFromString(100, 60_000).default(5000),
  READINESS_TIMEOUT_MS: intFromString(100, 30_000).default(2000),
  CORS_ORIGINS: z.string().default(''),
  BODY_LIMIT_BYTES: intFromString(1024, 50 * 1024 * 1024).default(1024 * 1024),
  // 'false' (default): use the socket address. A whole number 1-10: the number of trusted reverse proxies in front
  // of the API (the client address is read that many hops from the right of X-Forwarded-For, so a client cannot
  // forge it). 'true' trusts every hop and so lets a client choose its own address; allowed outside
  // staging/production only (see deployment-requirements.ts).
  TRUST_PROXY: z
    .string()
    .regex(
      /^(true|false|[1-9]|10)$/,
      "must be 'false', a number of proxy hops from 1 to 10, or 'true'",
    )
    .default('false')
    .transform((v): boolean | number => (v === 'true' ? true : v === 'false' ? false : Number(v))),
  ENABLE_API_DOCS: z.enum(['true', 'false']).optional(),
  MIGRATIONS_DIR: z.string().min(1).optional(),
  // product photos (D-016): 'local' = files under MEDIA_LOCAL_DIR, 'none' = photo endpoints answer 503
  MEDIA_STORAGE: z.enum(['local', 'none']).optional(),
  MEDIA_LOCAL_DIR: z.string().min(1).optional(),
  MEDIA_MAX_BYTES: intFromString(1024, 5 * 1024 * 1024).default(2 * 1024 * 1024),
  // --- alerts worker and web push (D-065, D-017) ---
  // 'none' = no provider is set up: alerts are stored and shown, no push is planned or sent
  PUSH_PROVIDER: z.enum(['none']).default('none'),
  PUSH_TIMEOUT_MS: intFromString(500, 60_000).default(5000),
  ALERTS_INTERVAL_SECONDS: intFromString(10, 86_400).default(300),
  // --- authentication (D-011 / D-030) ---
  AUTH_JWT_SECRET: z.string().optional(),
  // --- Sign in with Google (D-091) ---
  // OAuth client id(s) from Google Cloud, comma separated. Unset = Google sign-in answers 503.
  GOOGLE_CLIENT_IDS: z.string().default(''),
  // where Google's signing keys are read; only tests change it (refused in staging and production)
  GOOGLE_JWKS_URL: z.url().optional(),
  // --- Platform Operator web sessions (D-071) ---
  // 32 random bytes, base64. Encrypts operators' TOTP secrets. Unset = operator login answers 503.
  OPERATOR_MFA_KEY: z.string().optional(),
  // the previous key, kept only while rotating (secrets still under it are re-encrypted on use)
  OPERATOR_MFA_KEY_PREVIOUS: z.string().optional(),
  OPERATOR_SESSION_IDLE_MINUTES: intFromString(1, 240).default(15),
  OPERATOR_SESSION_MAX_HOURS: intFromString(1, 24).default(8),
  OPERATOR_CHALLENGE_MINUTES: intFromString(1, 30).default(5),
  AUTH_ACCESS_TOKEN_TTL_SECONDS: intFromString(30, 3600).default(900),
  AUTH_REFRESH_TOKEN_TTL_DAYS: intFromString(1, 90).default(30),
  AUTH_SESSION_MAX_DAYS: intFromString(1, 365).default(90),
  AUTH_INVITE_TTL_HOURS: intFromString(1, 720).default(72),
  AUTH_RESET_CODE_TTL_HOURS: intFromString(1, 168).default(24),
  AUTH_MAX_FAILED_LOGINS: intFromString(1, 100).default(5),
  AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT: intFromString(1, 10_000).default(50),
  AUTH_MAX_ATTEMPTS_PER_IP: intFromString(1, 10_000).default(30),
  // records of discarded changes accepted in any 24 hours (D-079)
  // stock events kept in memory across all businesses (D-081); 0 turns the cache off
  STOCK_CACHE_MAX_EVENTS: intFromString(0, 2_000_000).default(100_000),
  DEVICE_RECORDS_PER_USER_DAILY: intFromString(1, 1000).default(40),
  DEVICE_RECORDS_PER_DEVICE_DAILY: intFromString(1, 1000).default(20),
  AUTH_REGISTRATION_INVITE_TTL_DAYS: intFromString(1, 90).default(14),
  AUTH_ATTEMPT_WINDOW_SECONDS: intFromString(1, 86_400).default(900),
  AUTH_ARGON2_MEMORY_KIB: intFromString(8, 1_048_576).default(19_456),
  AUTH_ARGON2_PASSES: intFromString(1, 20).default(2),
  AUTH_ARGON2_PARALLELISM: intFromString(1, 16).default(1),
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
    /** PEM text; unset means the system's certificate authorities */
    sslCa?: string;
    connectTimeoutMs: number;
  };
  readinessTimeoutMs: number;
  corsOrigins: string[];
  bodyLimitBytes: number;
  stockCacheMaxEvents: number;
  deviceRecords: { perUserDaily: number; perDeviceDaily: number };
  /** false = socket address; a number = trusted proxy hops; true = trust every hop (not allowed when deployed) */
  trustProxy: boolean | number;
  apiDocsEnabled: boolean;
  migrationsDir: string | undefined;
  media: MediaConfig;
  auth: AuthConfig;
  alerts: { intervalSeconds: number };
  push: { provider: 'none'; timeoutMs: number };
}

export interface MediaConfig {
  storage: 'local' | 'none';
  /** directory for the local adapter (set when storage is 'local') */
  localDir: string | undefined;
  maxBytes: number;
}

export interface OperatorWebConfig {
  /** AES-256-GCM key for TOTP secrets; undefined = the operator web login is not configured (503) */
  mfaKey: Buffer | undefined;
  mfaKeyPrevious: Buffer | undefined;
  idleMinutes: number;
  maxHours: number;
  challengeMinutes: number;
}

export interface AuthConfig {
  operator: OperatorWebConfig;
  /** HS256 signing secret. Generated per process outside staging/production when unset. */
  jwtSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  sessionMaxDays: number;
  inviteTtlHours: number;
  resetCodeTtlHours: number;
  /** failures per account AND client address before that pair is slowed down */
  maxFailedLogins: number;
  /** failures per account across all addresses before unfamiliar addresses are slowed down */
  maxFailedLoginsPerAccount: number;
  maxAttemptsPerIp: number;
  /** default life of a registration code an operator issues */
  registrationInviteTtlDays: number;
  attemptWindowSeconds: number;
  argon2: { memoryKiB: number; passes: number; parallelism: number };
  google: GoogleConfig;
}

export interface GoogleConfig {
  /** accepted audiences (OAuth client ids); empty = Google sign-in is not set up (503) */
  clientIds: string[];
  jwksUrl: string;
}

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/** OWASP minimums for Argon2id (19 MiB, 2 passes, 1 lane); enforced in staging and production. */
export const ARGON2_MIN = { memoryKiB: 19_456, passes: 2 } as const;
export const JWT_SECRET_MIN_LENGTH = 32;

/** A base64 32-byte key, or undefined when unset. Messages name the variable only, never the value. */
function decodeKey(raw: string | undefined, name: string, problems: string[]): Buffer | undefined {
  if (raw === undefined || raw === '') return undefined;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) {
    problems.push(`${name}: must be exactly 32 random bytes, base64 encoded`);
    return undefined;
  }
  // an obviously non-random key (all zero bytes, a repeated pattern) is refused: it would protect nothing
  if (new Set(key).size < 8) {
    problems.push(
      `${name}: does not look random; generate it with a cryptographic random generator`,
    );
    return undefined;
  }
  return key;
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
    } else if (e.DATABASE_SSL !== 'verify-full') {
      problems.push(
        'DATABASE_SSL: must be "verify-full" in staging and production ("disable" and "require" do not check the server certificate)',
      );
    }
    // the driver lets these URL parameters replace the TLS settings above
    // Names are checked as the driver reads them (percent-decoded), not as they are written.
    if ([...url.searchParams.keys()].some((name) => name.toLowerCase().startsWith('ssl'))) {
      problems.push(
        'DATABASE_URL: must not set sslmode or other ssl parameters in staging and production; use DATABASE_SSL and DATABASE_SSL_CA',
      );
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
  if (productionLike) {
    if (e.AUTH_JWT_SECRET === undefined || e.AUTH_JWT_SECRET.length < JWT_SECRET_MIN_LENGTH) {
      problems.push(
        `AUTH_JWT_SECRET: required in staging and production, at least ${JWT_SECRET_MIN_LENGTH} characters`,
      );
    }
    if (
      e.AUTH_ARGON2_MEMORY_KIB < ARGON2_MIN.memoryKiB ||
      e.AUTH_ARGON2_PASSES < ARGON2_MIN.passes
    ) {
      problems.push('AUTH_ARGON2_*: weaker than the Argon2id minimum in staging and production');
    }
  } else if (
    e.AUTH_JWT_SECRET !== undefined &&
    e.AUTH_JWT_SECRET.length > 0 &&
    e.AUTH_JWT_SECRET.length < JWT_SECRET_MIN_LENGTH
  ) {
    problems.push(`AUTH_JWT_SECRET: at least ${JWT_SECRET_MIN_LENGTH} characters when set`);
  }
  if (e.AUTH_SESSION_MAX_DAYS < e.AUTH_REFRESH_TOKEN_TTL_DAYS) {
    problems.push('AUTH_SESSION_MAX_DAYS: must not be shorter than AUTH_REFRESH_TOKEN_TTL_DAYS');
  }
  if (e.AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT < e.AUTH_MAX_FAILED_LOGINS) {
    problems.push(
      'AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT: must not be lower than AUTH_MAX_FAILED_LOGINS',
    );
  }
  const googleClientIds = e.GOOGLE_CLIENT_IDS.split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  if (googleClientIds.some((id) => !/^[\w.-]+$/.test(id))) {
    problems.push('GOOGLE_CLIENT_IDS: each id must look like 1234-abc.apps.googleusercontent.com');
  }
  if (productionLike && e.GOOGLE_JWKS_URL !== undefined) {
    problems.push('GOOGLE_JWKS_URL: not allowed in staging and production');
  }

  const mediaStorage = e.MEDIA_STORAGE ?? (productionLike ? 'none' : 'local');
  if (mediaStorage === 'local' && productionLike && e.MEDIA_LOCAL_DIR === undefined) {
    problems.push('MEDIA_LOCAL_DIR: required in staging and production when MEDIA_STORAGE=local');
  }
  const mfaKey = decodeKey(e.OPERATOR_MFA_KEY, 'OPERATOR_MFA_KEY', problems);
  const mfaKeyPrevious = decodeKey(
    e.OPERATOR_MFA_KEY_PREVIOUS,
    'OPERATOR_MFA_KEY_PREVIOUS',
    problems,
  );
  if (mfaKeyPrevious !== undefined && mfaKey === undefined) {
    problems.push('OPERATOR_MFA_KEY_PREVIOUS: needs OPERATOR_MFA_KEY as well');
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
      ...(e.DATABASE_SSL_CA === undefined ? {} : { sslCa: e.DATABASE_SSL_CA }),
      connectTimeoutMs: e.DATABASE_CONNECT_TIMEOUT_MS,
    },
    readinessTimeoutMs: e.READINESS_TIMEOUT_MS,
    corsOrigins,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    stockCacheMaxEvents: e.STOCK_CACHE_MAX_EVENTS,
    deviceRecords: {
      perUserDaily: e.DEVICE_RECORDS_PER_USER_DAILY,
      perDeviceDaily: e.DEVICE_RECORDS_PER_DEVICE_DAILY,
    },
    trustProxy: e.TRUST_PROXY,
    apiDocsEnabled:
      e.ENABLE_API_DOCS === undefined ? !productionLike : e.ENABLE_API_DOCS === 'true',
    migrationsDir: e.MIGRATIONS_DIR,
    media: {
      storage: mediaStorage,
      localDir: mediaStorage === 'local' ? (e.MEDIA_LOCAL_DIR ?? './var/media') : undefined,
      maxBytes: e.MEDIA_MAX_BYTES,
    },
    alerts: { intervalSeconds: e.ALERTS_INTERVAL_SECONDS },
    push: { provider: e.PUSH_PROVIDER, timeoutMs: e.PUSH_TIMEOUT_MS },
    auth: {
      operator: {
        mfaKey,
        mfaKeyPrevious,
        idleMinutes: e.OPERATOR_SESSION_IDLE_MINUTES,
        maxHours: e.OPERATOR_SESSION_MAX_HOURS,
        challengeMinutes: e.OPERATOR_CHALLENGE_MINUTES,
      },
      jwtSecret:
        e.AUTH_JWT_SECRET !== undefined && e.AUTH_JWT_SECRET.length > 0
          ? e.AUTH_JWT_SECRET
          : randomBytes(48).toString('base64url'),
      accessTokenTtlSeconds: e.AUTH_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlDays: e.AUTH_REFRESH_TOKEN_TTL_DAYS,
      sessionMaxDays: e.AUTH_SESSION_MAX_DAYS,
      inviteTtlHours: e.AUTH_INVITE_TTL_HOURS,
      resetCodeTtlHours: e.AUTH_RESET_CODE_TTL_HOURS,
      maxFailedLogins: e.AUTH_MAX_FAILED_LOGINS,
      maxFailedLoginsPerAccount: e.AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT,
      maxAttemptsPerIp: e.AUTH_MAX_ATTEMPTS_PER_IP,
      registrationInviteTtlDays: e.AUTH_REGISTRATION_INVITE_TTL_DAYS,
      attemptWindowSeconds: e.AUTH_ATTEMPT_WINDOW_SECONDS,
      argon2: {
        memoryKiB: e.AUTH_ARGON2_MEMORY_KIB,
        passes: e.AUTH_ARGON2_PASSES,
        parallelism: e.AUTH_ARGON2_PARALLELISM,
      },
      google: { clientIds: googleClientIds, jwksUrl: e.GOOGLE_JWKS_URL ?? GOOGLE_JWKS_URL },
    },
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
