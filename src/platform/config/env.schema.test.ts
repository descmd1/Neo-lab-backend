import { describe, expect, it } from 'vitest';
import { ConfigError, describeConfig, parseConfig } from './env.schema.js';

const DEV = {
  APP_ENV: 'development',
  DATABASE_URL: 'postgres://u:secret-pw@localhost:54329/afro_dev',
};
const PROD = {
  APP_ENV: 'production',
  DATABASE_URL: 'postgres://u:secret-pw@db.internal:5432/afro',
  DATABASE_SSL: 'require',
  CORS_ORIGINS: 'https://app.example.com',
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
    expect(c.database.ssl).toBe('require');
  });

  it.each([
    ['missing DATABASE_SSL', { DATABASE_SSL: undefined }, 'DATABASE_SSL: required'],
    ['DATABASE_SSL=disable', { DATABASE_SSL: 'disable' }, 'must not be "disable"'],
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
    expect(text).toContain('afro');
  });
});
