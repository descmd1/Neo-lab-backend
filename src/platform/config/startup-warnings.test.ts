import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createRootLogger } from '../logging/logger.js';
import { parseConfig } from './env.schema.js';
import { logStartupWarnings, startupWarnings } from './startup-warnings.js';

const JWT = 'j'.repeat(48);
const DB_PASSWORD_CANARY = `dbpw-${randomBytes(6).toString('hex')}`;
const deployed = (appEnv: 'staging' | 'production', extra: Record<string, string> = {}) =>
  parseConfig({
    APP_ENV: appEnv,
    DATABASE_URL: `postgres://runtime:${DB_PASSWORD_CANARY}@db.example.com:5432/afro_${appEnv}`,
    DATABASE_SSL: 'verify-full',
    AUTH_JWT_SECRET: JWT,
    CORS_ORIGINS: 'https://app.example.com',
    ...extra,
  });
const goodKey = () => randomBytes(32).toString('base64');

function capture() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as { level: string; event?: string; code?: string; msg: string }),
  };
}

describe('startupWarnings', () => {
  it.each(['staging', 'production'] as const)(
    'warns about both settings in %s when the key is unset and TRUST_PROXY is false',
    (env) => {
      const codes = startupWarnings(deployed(env)).map((w) => w.code);
      expect(codes).toEqual(['OPERATOR_MFA_KEY_UNSET', 'TRUST_PROXY_DISABLED']);
    },
  );

  it('warns only about what is wrong', () => {
    expect(
      startupWarnings(deployed('production', { OPERATOR_MFA_KEY: goodKey() })).map((w) => w.code),
    ).toEqual(['TRUST_PROXY_DISABLED']);
    expect(
      startupWarnings(deployed('production', { TRUST_PROXY: 'true' })).map((w) => w.code),
    ).toEqual(['OPERATOR_MFA_KEY_UNSET']);
  });

  it('advises a proxy hop count and never TRUST_PROXY=true', () => {
    const message = startupWarnings(deployed('production')).find(
      (w) => w.code === 'TRUST_PROXY_DISABLED',
    )?.message;
    expect(message).toContain('number of trusted proxy hops (1 to 10)');
    expect(message).not.toMatch(/TRUST_PROXY=true/i);
  });

  it('is silent when both are set correctly', () => {
    expect(
      startupWarnings(deployed('production', { OPERATOR_MFA_KEY: goodKey(), TRUST_PROXY: 'true' })),
    ).toEqual([]);
  });

  it('is silent in development and test, whatever is set', () => {
    for (const env of [
      { APP_ENV: 'development', DATABASE_URL: 'postgres://u:p@localhost:5432/afro_dev' },
      { APP_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost:5432/afro_test_x' },
    ]) {
      expect(startupWarnings(parseConfig(env))).toEqual([]);
    }
  });

  it('never contains a value: only variable names', () => {
    const key = goodKey();
    const config = deployed('production', { OPERATOR_MFA_KEY: key });
    const text = JSON.stringify(startupWarnings(config));
    for (const secret of [
      key,
      JWT,
      DB_PASSWORD_CANARY,
      Buffer.from(key, 'base64').toString('hex'),
    ]) {
      expect(text).not.toContain(secret);
    }
    const unset = JSON.stringify(startupWarnings(deployed('staging')));
    expect(unset).not.toContain(JWT);
    expect(unset).not.toContain(DB_PASSWORD_CANARY);
  });
});

describe('logStartupWarnings', () => {
  it('writes one WARN line per warning with a fixed event and code, and no secret', () => {
    const sink = capture();
    const logger = createRootLogger('info', sink.stream);
    const key = goodKey();
    logStartupWarnings(logger, deployed('production', { OPERATOR_MFA_KEY: key }));
    const lines = sink.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'warn',
      event: 'config_warning',
      code: 'TRUST_PROXY_DISABLED',
    });
    for (const secret of [key, JWT, DB_PASSWORD_CANARY]) expect(sink.text()).not.toContain(secret);
  });

  it('logs nothing when there is nothing to warn about', () => {
    const sink = capture();
    logStartupWarnings(
      createRootLogger('info', sink.stream),
      deployed('production', { OPERATOR_MFA_KEY: goodKey(), TRUST_PROXY: 'true' }),
    );
    expect(sink.text()).toBe('');
  });

  it('does not change the configuration', () => {
    const config = deployed('production');
    const before = JSON.stringify(config);
    logStartupWarnings(createRootLogger('info', capture().stream), config);
    expect(JSON.stringify(config)).toBe(before);
  });

  it('can never stop the application starting, even when the logger itself fails', () => {
    const broken = {
      warn: () => {
        throw new Error('log sink down');
      },
    };
    expect(() => {
      logStartupWarnings(broken, deployed('production'));
    }).not.toThrow();
  });

  it('does not touch what is enforced: the same configuration still parses and the same settings apply', () => {
    // the warnings are advice; the validation that refuses weak settings is unchanged
    expect(() =>
      parseConfig({ APP_ENV: 'production', DATABASE_URL: 'postgres://u:p@db.example.com:5432/x' }),
    ).toThrow();
    const config = deployed('production');
    expect(config.trustProxy).toBe(false);
    expect(config.auth.operator.mfaKey).toBeUndefined();
  });
});
