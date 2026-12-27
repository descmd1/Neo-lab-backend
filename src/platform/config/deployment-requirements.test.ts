import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertDeploymentRequirements,
  deploymentRequirementProblems,
} from './deployment-requirements.js';
import { ConfigError, parseConfig } from './env.schema.js';

const JWT = 'j'.repeat(48);
const DB_PASSWORD_CANARY = `dbpw-${randomBytes(6).toString('hex')}`;
const goodKey = () => randomBytes(32).toString('base64');

/** a complete, valid deployed environment; each test removes or changes one thing */
const deployedEnv = (
  appEnv: 'staging' | 'production',
  extra: Record<string, string | undefined> = {},
) => {
  const env: Record<string, string | undefined> = {
    APP_ENV: appEnv,
    DATABASE_URL: `postgres://runtime:${DB_PASSWORD_CANARY}@db.example.com:5432/afro_${appEnv}`,
    DATABASE_SSL: 'verify-full',
    AUTH_JWT_SECRET: JWT,
    CORS_ORIGINS: 'https://app.example.com',
    OPERATOR_MFA_KEY: goodKey(),
    TRUST_PROXY: '1',
    API_INSTANCE_COUNT: '1',
    ...extra,
  };
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined));
};
const problems = (env: Record<string, string | undefined>) =>
  deploymentRequirementProblems(parseConfig(env), env);

describe('deployment requirements (API process, staging and production)', () => {
  it.each(['staging', 'production'] as const)('%s: a complete setting set passes', (appEnv) => {
    const env = deployedEnv(appEnv);
    expect(problems(env)).toEqual([]);
    expect(() => {
      assertDeploymentRequirements(parseConfig(env), env);
    }).not.toThrow();
  });

  describe('OPERATOR_MFA_KEY', () => {
    it.each(['staging', 'production'] as const)('%s: a missing key blocks start-up', (appEnv) => {
      const env = deployedEnv(appEnv, { OPERATOR_MFA_KEY: undefined });
      expect(problems(env).join('\n')).toMatch(/^OPERATOR_MFA_KEY: required/);
      expect(() => {
        assertDeploymentRequirements(parseConfig(env), env);
      }).toThrow(ConfigError);
    });

    it('an empty key counts as missing', () => {
      expect(problems(deployedEnv('production', { OPERATOR_MFA_KEY: '' })).join()).toMatch(
        /OPERATOR_MFA_KEY: required/,
      );
    });

    it.each([
      ['not base64 / wrong length', 'short'],
      ['16 bytes', randomBytes(16).toString('base64')],
      ['all zero bytes', Buffer.alloc(32).toString('base64')],
    ])('an invalid key (%s) is refused in every environment', (_n, bad) => {
      expect(() => parseConfig(deployedEnv('production', { OPERATOR_MFA_KEY: bad }))).toThrow(
        ConfigError,
      );
      expect(() =>
        parseConfig({
          APP_ENV: 'development',
          DATABASE_URL: 'postgres://u:p@localhost:5432/afro_dev',
          OPERATOR_MFA_KEY: bad,
        }),
      ).toThrow(ConfigError);
    });

    it('the message never contains the key, the JWT secret or the database password', () => {
      const key = goodKey();
      const bad = key.slice(0, 20);
      let message = '';
      try {
        parseConfig(deployedEnv('production', { OPERATOR_MFA_KEY: bad }));
      } catch (e) {
        message = (e as Error).message;
      }
      const missing = deploymentRequirementProblems(
        parseConfig(deployedEnv('production', { OPERATOR_MFA_KEY: undefined })),
        deployedEnv('production', { OPERATOR_MFA_KEY: undefined }),
      ).join('\n');
      for (const text of [message, missing]) {
        for (const secret of [key, bad, JWT, DB_PASSWORD_CANARY]) {
          expect(text).not.toContain(secret);
        }
      }
    });
  });

  describe('TRUST_PROXY', () => {
    it('must be set explicitly: absent blocks start-up', () => {
      const env = deployedEnv('production', { TRUST_PROXY: undefined });
      expect(problems(env).join('\n')).toMatch(/TRUST_PROXY: must be set explicitly/);
      expect(() => {
        assertDeploymentRequirements(parseConfig(env), env);
      }).toThrow(ConfigError);
    });

    it('an empty or blank value is refused already when the configuration is read', () => {
      for (const v of ['', '  ']) {
        expect(() => parseConfig(deployedEnv('production', { TRUST_PROXY: v })), v).toThrow(
          /TRUST_PROXY/,
        );
      }
    });

    it('accepts false (clients reach the API directly) and a hop count', () => {
      for (const v of ['false', '1', '2', '10']) {
        expect(problems(deployedEnv('production', { TRUST_PROXY: v })), v).toEqual([]);
      }
    });

    it("refuses 'true' when deployed: it trusts a forgeable first entry", () => {
      const out = problems(deployedEnv('production', { TRUST_PROXY: 'true' })).join('\n');
      expect(out).toMatch(/TRUST_PROXY: "true" trusts every X-Forwarded-For entry/);
    });

    it.each(['0', '11', '-1', '1.5', 'yes', '1 ', 'TRUE'])(
      'rejects the malformed value %j',
      (v) => {
        expect(() => parseConfig(deployedEnv('production', { TRUST_PROXY: v }))).toThrow(
          /TRUST_PROXY/,
        );
      },
    );

    it('parses to false, a number, or true', () => {
      const dev = (v?: string) =>
        parseConfig({
          APP_ENV: 'development',
          DATABASE_URL: 'postgres://u:p@localhost:5432/afro_dev',
          ...(v === undefined ? {} : { TRUST_PROXY: v }),
        }).trustProxy;
      expect(dev()).toBe(false);
      expect(dev('false')).toBe(false);
      expect(dev('true')).toBe(true);
      expect(dev('1')).toBe(1);
      expect(dev('3')).toBe(3);
    });
  });

  describe('API_INSTANCE_COUNT (a declaration, not a measurement)', () => {
    it.each([undefined, '', '2', '0', 'one', '01', '1.0'])('%j blocks start-up', (v) => {
      const out = problems(deployedEnv('production', { API_INSTANCE_COUNT: v })).join('\n');
      expect(out).toMatch(/API_INSTANCE_COUNT: must be set to 1/);
    });

    it('says plainly that it declares and does not check', () => {
      const out = problems(deployedEnv('staging', { API_INSTANCE_COUNT: undefined })).join('\n');
      expect(out).toMatch(/declaration .* not a check/);
    });
  });

  it('reports every missing requirement at once', () => {
    const env = deployedEnv('production', {
      OPERATOR_MFA_KEY: undefined,
      TRUST_PROXY: undefined,
      API_INSTANCE_COUNT: undefined,
    });
    const out = problems(env);
    expect(out.map((p) => p.split(':')[0])).toEqual([
      'OPERATOR_MFA_KEY',
      'TRUST_PROXY',
      'API_INSTANCE_COUNT',
    ]);
  });

  it('applies to nothing in development and test', () => {
    for (const env of [
      { APP_ENV: 'development', DATABASE_URL: 'postgres://u:p@localhost:5432/afro_dev' },
      { APP_ENV: 'test', DATABASE_URL: 'postgres://u:p@localhost:5432/afro_test_x' },
    ]) {
      expect(deploymentRequirementProblems(parseConfig(env), env)).toEqual([]);
      expect(() => {
        assertDeploymentRequirements(parseConfig(env), env);
      }).not.toThrow();
    }
  });

  it('is not part of parseConfig: the worker, migrations and CLI tools do not need these settings', () => {
    const env = deployedEnv('production', {
      OPERATOR_MFA_KEY: undefined,
      TRUST_PROXY: undefined,
      API_INSTANCE_COUNT: undefined,
    });
    expect(() => parseConfig(env)).not.toThrow();
  });
});
