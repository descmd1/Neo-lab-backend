export type DatabaseCheck = 'up' | 'down';
export type MigrationsCheck = 'current' | 'pending' | 'unknown';
export type RoleCheck = 'ok' | 'unsafe' | 'unknown';

export interface ReadinessChecks {
  database: DatabaseCheck;
  migrations: MigrationsCheck;
  databaseRole: RoleCheck;
}

export interface ReadinessResult {
  ready: boolean;
  checks: ReadinessChecks;
}

/**
 * Pure decision: the service takes traffic only when the database answers, every migration in
 * this build is applied, and (staging/production) the app connects with a role that cannot bypass
 * row-level security.
 */
export function evaluateReadiness(
  checks: ReadinessChecks,
  options: { enforceSafeRole: boolean },
): ReadinessResult {
  const roleOk = checks.databaseRole === 'ok' || !options.enforceSafeRole;
  return {
    ready: checks.database === 'up' && checks.migrations === 'current' && roleOk,
    checks,
  };
}
