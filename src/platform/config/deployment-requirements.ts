import { ConfigError, type AppConfig } from './env.schema.js';

/** The most reverse proxies we accept in TRUST_PROXY; more than this is almost certainly a mistake. */
export const MAX_PROXY_HOPS = 10;

/**
 * Requirements that apply only to the API process when it is deployed (staging and production). They are
 * checked at start-up in `main.ts` and nowhere else: `parseConfig` is shared by the worker, the migration
 * script and the operator CLI, which must not be forced to carry API-only settings. In development and
 * test nothing here applies.
 *
 * Every message names a variable and a rule, never a value.
 *
 * `API_INSTANCE_COUNT` is a DECLARATION by whoever deploys the API, not a measurement. The process has no
 * reliable way to count the instances running elsewhere, so this cannot detect a second instance; it makes
 * the single-instance rule (D-030/D-044: rate-limit counters live in memory) an explicit, reviewable setting
 * instead of an unstated assumption.
 */
export function deploymentRequirementProblems(
  config: Pick<AppConfig, 'isProductionLike' | 'trustProxy'> & {
    auth: { operator: { mfaKey: unknown } };
  },
  env: Record<string, string | undefined>,
): string[] {
  if (!config.isProductionLike) return [];
  const problems: string[] = [];

  // A malformed key is already refused by parseConfig in every environment; this covers a missing one.
  if (config.auth.operator.mfaKey === undefined) {
    problems.push(
      'OPERATOR_MFA_KEY: required in staging and production (32 random bytes, base64 encoded); it encrypts the authenticator secrets of Platform Operators',
    );
  }

  const proxy = env.TRUST_PROXY;
  if (proxy === undefined || proxy.trim() === '') {
    problems.push(
      `TRUST_PROXY: must be set explicitly in staging and production: the number of reverse proxies in front of the API (1 to ${MAX_PROXY_HOPS}), or "false" if clients reach the API directly`,
    );
  } else if (config.trustProxy === true) {
    problems.push(
      `TRUST_PROXY: "true" trusts every X-Forwarded-For entry, so a client could choose its own address and dodge the per-address rate limits; set the number of proxy hops (1 to ${MAX_PROXY_HOPS}) instead`,
    );
  }

  if (env.API_INSTANCE_COUNT !== '1') {
    problems.push(
      'API_INSTANCE_COUNT: must be set to 1 in staging and production. Rate-limit counters are held in memory, so a second API instance would multiply every limit; this is a declaration that exactly one instance runs, not a check',
    );
  }
  return problems;
}

/** Throws a ConfigError (the same type `parseConfig` throws) when a deployed API is missing a requirement. */
export function assertDeploymentRequirements(
  config: Parameters<typeof deploymentRequirementProblems>[0],
  env: Record<string, string | undefined>,
): void {
  const problems = deploymentRequirementProblems(config, env);
  if (problems.length > 0) throw new ConfigError(problems);
}
