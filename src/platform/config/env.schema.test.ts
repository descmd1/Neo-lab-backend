import { describe, expect, it } from 'vitest';
import { ConfigError, describeConfig, parseConfig } from './env.schema.js';

const DEV = {
  APP_ENV: 'development',
  DATABASE_URL: 'postgres://u:secret-pw@localhost:54329/afro_dev',
};
const PROD = {
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://u:secret-pw@db.internal:5432/afro',
  DATABASE_SSL: 'verify-full',
  CORS_ORIGINS: 'https://app.example.com',
  AUTH_JWT_SECRET: 'test-only-'.repeat(5), // synthetic, 45 characters; not a real secret
};

function problems(env: Record<string, string | undefined>): string[] {
  try {
    parseConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  return [];
}

describe('parseConfig', () => {
  it('applies defaults for a development environment', () => {
    const c = parseConfig(DEV);
    expect(c).toMatchObject({
      appEnv: 'development',
      port: 3000,
      logLevel: 'info',
      isProductionLike: false,
      apiDocsEnabled: true,
      trustProxy: false,
    });
    expect(c.database).toMatchObject({ name: 'afro_dev', poolMax: 10, ssl: 'disable' });
    expect(c.corsOrigins).toEqual([]);
  });

  it('coerces numeric strings and parses CORS origins', () => {
    const c = parseConfig({
      ...DEV,
      PORT: '8080',
      DATABASE_POOL_MAX: '4',
      CORS_ORIGINS: ' http://a.test , https://b.test:3001 ',
      TRUST_PROXY: 'true',
    });
    expect(c.port).toBe(8080);
    expect(c.database.poolMax).toBe(4);
    expect(c.corsOrigins).toEqual(['http://a.test', 'https://b.test:3001']);
    expect(c.trustProxy).toBe(true);
  });

  it('is silent by default in test and requires a test database name', () => {
    const ok = parseConfig({
      APP_ENV: 'test',
      DATABASE_URL: 'postgres://u:p@localhost/afro_test_1',
    });
    expect(ok.logLevel).toBe('silent');
    expect(
      problems({ APP_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost/afro_dev' }),
    ).toEqual([expect.stringContaining('database name must contain "test"')]);
  });

  it('refuses a non-local database in development', () => {
    expect(problems({ ...DEV, DATABASE_URL: 'postgres://u:p@db.example.com/afro_dev' })).toEqual([
      expect.stringContaining('host must be local'),
    ]);
  });

  it('accepts a complete production configuration and hides docs by default', () => {
    const c = parseConfig(PROD);
    expect(c.isProductionLike).toBe(true);
    expect(c.apiDocsEnabled).toBe(false);
    expect(c.database.ssl).toBe('verify-full');
  });

  it.each([
    ['missing DATABASE_SSL', { DATABASE_SSL: undefined }, 'DATABASE_SSL: required'],
    ['DATABASE_SSL=disable', { DATABASE_SSL: 'disable' }, 'must be "verify-full"'],
    ['DATABASE_SSL=require', { DATABASE_SSL: 'require' }, 'must be "verify-full"'],
    [
      'sslmode in the URL',
      { DATABASE_URL: 'postgres://app:pw@db.internal:5432/afro?sslmode=no-verify' },
      'must not set sslmode',
    ],
    ['wildcard CORS', { CORS_ORIGINS: '*' }, 'wildcard'],
    ['debug logging', { LOG_LEVEL: 'debug' }, 'debug/trace is not allowed'],
    ['test database name', { DATABASE_URL: 'postgres://u:p@h/test' }, 'named "test"'],
  ])('rejects production with %s', (_label, override, message) => {
    expect(problems({ ...PROD, ...override })).toEqual([expect.stringContaining(message)]);
  });

  it('rejects staging the same way as production', () => {
    expect(problems({ ...PROD, APP_ENV: 'staging', DATABASE_SSL: undefined })).toHaveLength(1);
  });

  it.each([
    ['unknown APP_ENV', { APP_ENV: 'qa' }],
    ['missing APP_ENV', { APP_ENV: undefined }],
    ['non-postgres URL', { DATABASE_URL: 'mysql://u:p@localhost/db' }],
    ['database URL without a database', { DATABASE_URL: 'postgres://u:p@localhost' }],
    ['garbage URL', { DATABASE_URL: 'not a url' }],
    ['port out of range', { PORT: '70000' }],
    ['non-integer pool size', { DATABASE_POOL_MAX: '2.5' }],
    ['bad log level', { LOG_LEVEL: 'verbose' }],
    ['CORS origin with a path', { CORS_ORIGINS: 'https://a.test/app' }],
  ])('rejects %s', (_label, override) => {
    expect(problems({ ...DEV, ...override }).length).toBeGreaterThan(0);
  });

  it('never echoes the database password in error messages', () => {
    for (const env of [
      { ...DEV, DATABASE_URL: 'mysql://u:secret-pw@localhost/db' },
      { ...PROD, DATABASE_SSL: undefined },
      { APP_ENV: 'test', DATABASE_URL: 'postgres://u:secret-pw@localhost/afro_dev' },
    ]) {
      expect(problems(env).join('\n')).not.toContain('secret-pw');
    }
  });

  it('describeConfig omits the connection string and credentials', () => {
    const text = JSON.stringify(describeConfig(parseConfig(PROD)));
    expect(text).not.toContain('secret-pw');
    expect(text).not.toContain('postgres://');
    expect(text).not.toContain('jwt-test-secret');
    expect(text).toContain('afro');
  });
});

describe('authentication settings', () => {
  it('uses documented defaults', () => {
    const { auth } = parseConfig(DEV);
    expect(auth).toMatchObject({
      accessTokenTtlSeconds: 900,
      refreshTokenTtlDays: 30,
      sessionMaxDays: 90,
      inviteTtlHours: 72,
      resetCodeTtlHours: 24,
      maxFailedLogins: 5,
      maxFailedLoginsPerAccount: 50,
      maxAttemptsPerIp: 30,
      registrationInviteTtlDays: 14,
      attemptWindowSeconds: 900,
      argon2: { memoryKiB: 19_456, passes: 2, parallelism: 1 },
    });
  });

  it('refuses an account-wide failure limit lower than the per-address limit', () => {
    expect(
      problems({
        ...DEV,
        AUTH_MAX_FAILED_LOGINS: '10',
        AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT: '5',
      }),
    ).toEqual([expect.stringContaining('AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT')]);
    expect(
      parseConfig({ ...DEV, AUTH_MAX_FAILED_LOGINS: '5', AUTH_MAX_FAILED_LOGINS_PER_ACCOUNT: '5' })
        .auth.maxFailedLoginsPerAccount,
    ).toBe(5);
  });

  it('has no fixed or demo registration code: the setting is not part of the configuration', () => {
    const config = parseConfig({ ...DEV, AUTH_DEMO_REGISTRATION_CODE: '123456' });
    expect(Object.keys(config.auth).join(' ')).not.toMatch(/demo/i);
    expect(JSON.stringify(config)).not.toContain('123456');
    expect(problems({ ...PROD, AUTH_DEMO_REGISTRATION_CODE: '123456' })).toEqual([]);
  });

  it('bounds the registration code lifetime to 1..90 days', () => {
    expect(problems({ ...DEV, AUTH_REGISTRATION_INVITE_TTL_DAYS: '0' })).toHaveLength(1);
    expect(problems({ ...DEV, AUTH_REGISTRATION_INVITE_TTL_DAYS: '91' })).toHaveLength(1);
    expect(
      parseConfig({ ...DEV, AUTH_REGISTRATION_INVITE_TTL_DAYS: '30' }).auth
        .registrationInviteTtlDays,
    ).toBe(30);
  });

  it('generates a different random signing secret per process when none is set outside production', () => {
    const a = parseConfig(DEV).auth.jwtSecret;
    const b = parseConfig(DEV).auth.jwtSecret;
    expect(a.length).toBeGreaterThanOrEqual(32);
    expect(a).not.toBe(b);
  });

  it('uses the configured secret as is', () => {
    expect(parseConfig(PROD).auth.jwtSecret).toBe(PROD.AUTH_JWT_SECRET);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['shorter than 32 characters', 'short-secret'],
  ])('requires a strong signing secret in production and staging (%s)', (_l, secret) => {
    for (const appEnv of ['production', 'staging']) {
      expect(problems({ ...PROD, APP_ENV: appEnv, AUTH_JWT_SECRET: secret })).toEqual([
        expect.stringContaining('AUTH_JWT_SECRET'),
      ]);
    }
  });

  it('rejects a too-short secret even in development when one is supplied', () => {
    expect(problems({ ...DEV, AUTH_JWT_SECRET: 'tiny' })).toEqual([
      expect.stringContaining('AUTH_JWT_SECRET'),
    ]);
  });

  it('never echoes the signing secret in an error', () => {
    const text = problems({
      ...PROD,
      AUTH_JWT_SECRET: 'short-secret',
      DATABASE_SSL: undefined,
    }).join(', ');
    expect(text).not.toContain('short-secret');
  });

  it('refuses weak Argon2id parameters in production but allows them in test', () => {
    expect(problems({ ...PROD, AUTH_ARGON2_MEMORY_KIB: '1024' })).toEqual([
      expect.stringContaining('AUTH_ARGON2'),
    ]);
    expect(problems({ ...PROD, AUTH_ARGON2_PASSES: '1' })).toEqual([
      expect.stringContaining('AUTH_ARGON2'),
    ]);
    expect(
      problems({
        APP_ENV: 'test',
        DATABASE_URL: 'postgres://u:p@localhost/afro_test_1',
        AUTH_ARGON2_MEMORY_KIB: '1024',
        AUTH_ARGON2_PASSES: '1',
      }),
    ).toEqual([]);
  });

  it('requires the session cap to be at least the refresh token lifetime', () => {
    expect(
      problems({ ...DEV, AUTH_REFRESH_TOKEN_TTL_DAYS: '60', AUTH_SESSION_MAX_DAYS: '30' }),
    ).toEqual([expect.stringContaining('AUTH_SESSION_MAX_DAYS')]);
  });

  it('stores product photos on local disk in development and turns them off in production by default', () => {
    expect(parseConfig(DEV).media).toEqual({
      storage: 'local',
      localDir: './var/media',
      maxBytes: 2 * 1024 * 1024,
    });
    expect(parseConfig(PROD).media).toEqual({
      storage: 'none',
      localDir: undefined,
      maxBytes: 2 * 1024 * 1024,
    });
  });

  it('needs an explicit directory for local photo storage in production, and bounds the photo size', () => {
    expect(problems({ ...PROD, MEDIA_STORAGE: 'local' })).toEqual([
      expect.stringContaining('MEDIA_LOCAL_DIR'),
    ]);
    expect(
      parseConfig({ ...PROD, MEDIA_STORAGE: 'local', MEDIA_LOCAL_DIR: '/data/media' }).media,
    ).toMatchObject({ storage: 'local', localDir: '/data/media' });
    expect(problems({ ...DEV, MEDIA_STORAGE: 's3' })).toEqual([
      expect.stringContaining('MEDIA_STORAGE'),
    ]);
    for (const bytes of ['10', String(6 * 1024 * 1024), 'lots'])
      expect(problems({ ...DEV, MEDIA_MAX_BYTES: bytes })).toEqual([
        expect.stringContaining('MEDIA_MAX_BYTES'),
      ]);
  });
});

describe('alerts worker and push settings (D-065)', () => {
  it('defaults to no push provider, a 5 s provider timeout and a 5 minute pass', () => {
    const c = parseConfig(DEV);
    expect(c.push).toEqual({ provider: 'none', timeoutMs: 5000 });
    expect(c.alerts).toEqual({ intervalSeconds: 300 });
  });

  it('accepts values in range and rejects the rest, naming only the variable', () => {
    const c = parseConfig({ ...DEV, PUSH_TIMEOUT_MS: '1000', ALERTS_INTERVAL_SECONDS: '60' });
    expect(c.push.timeoutMs).toBe(1000);
    expect(c.alerts.intervalSeconds).toBe(60);
    for (const [name, value] of [
      ['PUSH_PROVIDER', 'fcm'],
      ['PUSH_TIMEOUT_MS', '10'],
      ['ALERTS_INTERVAL_SECONDS', '1'],
      ['ALERTS_INTERVAL_SECONDS', 'often'],
    ] as const) {
      expect(problems({ ...DEV, [name]: value })).toEqual([expect.stringContaining(name)]);
    }
  });
});

describe('TLS parameters in DATABASE_URL', () => {
  const url = 'postgres://u:secret-pw@db.internal:5432/afro';
  const rejected = /DATABASE_URL: must not set sslmode or other ssl parameters/;

  it.each([
    'sslmode=no-verify',
    'sslmode=disable',
    'sslmode=verify-full',
    'ssl=false',
    'ssl=0',
    'sslrootcert=/tmp/ca.pem',
    'sslcert=/tmp/c.pem',
    'sslkey=/tmp/k.pem',
    'sslnegotiation=direct',
    'application_name=api&sslmode=require',
    // percent-encoded names, which the driver decodes
    '%73slmode=no-verify',
    'ssl%6Dode=disable',
    '%73%73%6C=0',
    'uselibpqcompat=true&%73slmode=require',
    's\tslmode=no-verify',
    // mixed case, encoded or not
    'SSLMode=no-verify',
    'Ssl=false',
    '%53SLMODE=disable',
  ])('refuses %j in staging and production, without echoing the URL', (query) => {
    for (const APP_ENV of ['staging', 'production']) {
      const found = problems({ ...PROD, APP_ENV, DATABASE_URL: `${url}?${query}` });
      expect(found.join('\n'), APP_ENV).toMatch(rejected);
      expect(found.join('\n')).not.toContain('secret-pw');
    }
  });

  it('accepts a production URL without them, with verify-full', () => {
    for (const DATABASE_URL of [
      url,
      `${url}?application_name=api&connect_timeout=5`,
      // "ssl" inside a value or in the password is not a parameter name
      'postgres://u:ssl%3Dx@db.internal:5432/afro?application_name=sslmode',
    ])
      expect(parseConfig({ ...PROD, DATABASE_URL }).database.ssl, DATABASE_URL).toBe('verify-full');
  });

  it('leaves local development as it was', () => {
    const c = parseConfig({
      APP_ENV: 'development',
      DATABASE_URL: 'postgres://u:pw@localhost:54329/afro_dev?sslmode=disable',
    });
    expect(c.database.ssl).toBe('disable');
  });
});

describe('Sign in with Google settings (D-091)', () => {
  it('is off when GOOGLE_CLIENT_IDS is unset, and reads Google’s published keys', () => {
    const c = parseConfig(DEV);
    expect(c.auth.google).toEqual({
      clientIds: [],
      jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
    });
  });

  it('accepts one or more client ids, comma separated', () => {
    const c = parseConfig({
      ...DEV,
      GOOGLE_CLIENT_IDS: ' 1-a.apps.googleusercontent.com , 2-b.apps.googleusercontent.com ',
    });
    expect(c.auth.google.clientIds).toEqual([
      '1-a.apps.googleusercontent.com',
      '2-b.apps.googleusercontent.com',
    ]);
  });

  it('refuses a malformed client id', () => {
    expect(problems({ ...DEV, GOOGLE_CLIENT_IDS: 'has space.apps' }).join()).toMatch(
      /^GOOGLE_CLIENT_IDS:/,
    );
  });

  it('refuses another key address in staging and production', () => {
    const env = { ...PROD, GOOGLE_JWKS_URL: 'https://keys.example/certs' };
    expect(problems(env).join('\n')).toMatch(/GOOGLE_JWKS_URL: not allowed/);
  });
});
