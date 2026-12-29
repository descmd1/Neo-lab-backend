import type { Logger } from 'pino';
import type { AppConfig } from './env.schema.js';

/**
 * Start-up warnings for settings that are valid but dangerous to leave as they are in a real deployment
 * (D-075). They are ADVICE ONLY: nothing here throws, changes the configuration, alters authentication or
 * rate limiting, or stops the application from starting. They apply to staging and production only, and a
 * message names a variable, never a value.
 */
export type StartupWarningCode = 'OPERATOR_MFA_KEY_UNSET' | 'TRUST_PROXY_DISABLED';

export interface StartupWarning {
  code: StartupWarningCode;
  message: string;
}

/** Pure: reads the configuration and returns what to warn about (nothing outside staging and production). */
export function startupWarnings(
  config: Pick<AppConfig, 'isProductionLike'> & {
    trustProxy: boolean | number;
    auth: { operator: { mfaKey: unknown } };
  },
): StartupWarning[] {
  if (!config.isProductionLike) return [];
  const warnings: StartupWarning[] = [];
  if (config.auth.operator.mfaKey === undefined) {
    warnings.push({
      code: 'OPERATOR_MFA_KEY_UNSET',
      message:
        'OPERATOR_MFA_KEY is not set: Platform Operator dashboard sign-in is disabled and answers 503. Business users are not affected.',
    });
  }
  if (!config.trustProxy) {
    warnings.push({
      code: 'TRUST_PROXY_DISABLED',
      message:
        'TRUST_PROXY is false: every client behind a reverse proxy appears to share one address, so per-address rate limits are shared by everyone. When the API runs behind a proxy, set TRUST_PROXY to the confirmed number of trusted proxy hops (1 to 10); keep "false" if clients reach it directly.',
    });
  }
  return warnings;
}

/** Logs each warning once at WARN level. Never throws, so a logging problem cannot prevent startup. */
export function logStartupWarnings(logger: Pick<Logger, 'warn'>, config: AppConfig): void {
  try {
    for (const w of startupWarnings(config)) {
      logger.warn({ event: 'config_warning', code: w.code }, w.message);
    }
  } catch {
    // advice only: a failure here must never stop the application from starting
  }
}
