import { describe, expect, it } from 'vitest';
import { evaluateReadiness, type ReadinessChecks } from './readiness.js';

const healthy: ReadinessChecks = { database: 'up', migrations: 'current', databaseRole: 'ok' };

describe('evaluateReadiness', () => {
  it('is ready when everything is healthy', () => {
    expect(evaluateReadiness(healthy, { enforceSafeRole: true }).ready).toBe(true);
  });

  it('is not ready when the database is down', () => {
    expect(
      evaluateReadiness({ ...healthy, database: 'down' }, { enforceSafeRole: false }).ready,
    ).toBe(false);
  });

  it.each(['pending', 'unknown'] as const)('is not ready when migrations are %s', (m) => {
    expect(evaluateReadiness({ ...healthy, migrations: m }, { enforceSafeRole: false }).ready).toBe(
      false,
    );
  });

  it('only enforces the safe-role rule where asked (staging/production)', () => {
    const unsafe = { ...healthy, databaseRole: 'unsafe' as const };
    expect(evaluateReadiness(unsafe, { enforceSafeRole: true }).ready).toBe(false);
    expect(evaluateReadiness(unsafe, { enforceSafeRole: false }).ready).toBe(true);
    const unknown = { ...healthy, databaseRole: 'unknown' as const };
    expect(evaluateReadiness(unknown, { enforceSafeRole: true }).ready).toBe(false);
  });

  it('returns the checks untouched so the endpoint can report them', () => {
    const r = evaluateReadiness({ ...healthy, database: 'down' }, { enforceSafeRole: false });
    expect(r.checks.database).toBe('down');
  });
});
