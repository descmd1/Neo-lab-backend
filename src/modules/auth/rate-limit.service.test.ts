import { describe, expect, it } from 'vitest';
import type { Clock } from '../../platform/clock.js';
import type { AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';
import {
  BASE_DELAY_MS,
  delayAfterFailures,
  KNOWN_ADDRESS_MS,
  RateLimitService,
} from './rate-limit.service.js';

class TestClock implements Clock {
  private ms = Date.UTC(2026, 0, 1);
  now(): Date {
    return new Date(this.ms);
  }
  advanceSeconds(s: number): void {
    this.ms += s * 1000;
  }
  advanceDays(d: number): void {
    this.ms += d * 86_400_000;
  }
}

const WINDOW = 900_000;

describe('delayAfterFailures (the progressive schedule)', () => {
  it('is zero below the limit', () => {
    for (let n = 0; n < 5; n++) expect(delayAfterFailures(n, 5, WINDOW)).toBe(0);
  });

  it('starts at 30 s at the limit and doubles with each further failure', () => {
    const seconds = [5, 6, 7, 8, 9].map((n) => delayAfterFailures(n, 5, WINDOW) / 1000);
    expect(seconds).toEqual([30, 60, 120, 240, 480]);
    expect(BASE_DELAY_MS).toBe(30_000);
  });

  it('never exceeds the window, however many failures', () => {
    expect(delayAfterFailures(10, 5, WINDOW)).toBe(WINDOW);
    expect(delayAfterFailures(10_000, 5, WINDOW)).toBe(WINDOW);
  });

  it('works for a limit of 1', () => {
    expect(delayAfterFailures(1, 1, WINDOW)).toBe(30_000);
  });
});

function service(over: Partial<AppConfig['auth']> = {}) {
  const clock = new TestClock();
  const config = {
    auth: {
      attemptWindowSeconds: WINDOW / 1000,
      maxFailedLogins: 3,
      maxFailedLoginsPerAccount: 6,
      maxAttemptsPerIp: 30,
      ...over,
    },
  } as unknown as AppConfig;
  const svc = new RateLimitService(config, clock);
  const allowed = (acct: string, ip: string): boolean => {
    try {
      svc.assertSignInAllowed('login', acct, ip);
      return true;
    } catch (e) {
      expect(e).toBeInstanceOf(ApiException);
      expect((e as ApiException).code).toBe('rate_limited');
      return false;
    }
  };
  return { svc, clock, allowed };
}

describe('RateLimitService', () => {
  it('slows an address after the limit, and only that address', () => {
    const { svc, allowed } = service();
    for (let i = 0; i < 3; i++) svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    expect(allowed('acct', '1.1.1.1')).toBe(false);
    expect(allowed('acct', '2.2.2.2')).toBe(true);
    expect(allowed('other', '1.1.1.1')).toBe(true);
  });

  it('releases after 30 s, then waits 60 s after one more failure', () => {
    const { svc, clock, allowed } = service();
    for (let i = 0; i < 3; i++) svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    clock.advanceSeconds(29);
    expect(allowed('acct', '1.1.1.1')).toBe(false);
    clock.advanceSeconds(1);
    expect(allowed('acct', '1.1.1.1')).toBe(true);
    svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    clock.advanceSeconds(59);
    expect(allowed('acct', '1.1.1.1')).toBe(false);
    clock.advanceSeconds(1);
    expect(allowed('acct', '1.1.1.1')).toBe(true);
  });

  it('a success clears that address and makes it familiar', () => {
    const { svc, allowed } = service();
    for (let i = 0; i < 2; i++) svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    svc.clearSignInFailures('login', 'acct', '1.1.1.1');
    svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    expect(allowed('acct', '1.1.1.1')).toBe(true);
  });

  it('the account-wide limit slows unfamiliar addresses only', () => {
    const { svc, allowed } = service();
    svc.clearSignInFailures('login', 'acct', '9.9.9.9'); // an address the owner signed in from
    for (let i = 1; i <= 6; i++) svc.recordSignInFailure('login', 'acct', `10.0.0.${i}`);
    expect(allowed('acct', '10.0.0.99')).toBe(false);
    expect(allowed('acct', '9.9.9.9')).toBe(true);
  });

  it('familiarity expires after 30 days', () => {
    const { svc, clock, allowed } = service();
    svc.clearSignInFailures('login', 'acct', '9.9.9.9');
    clock.advanceDays(KNOWN_ADDRESS_MS / 86_400_000 + 1);
    for (let i = 1; i <= 6; i++) svc.recordSignInFailure('login', 'acct', `10.0.0.${i}`);
    expect(allowed('acct', '9.9.9.9')).toBe(false);
  });

  it('the per-address cap across accounts applies, with a flat window', () => {
    const { svc, clock, allowed } = service({
      maxAttemptsPerIp: 4,
      maxFailedLogins: 10,
      maxFailedLoginsPerAccount: 100,
    });
    for (let i = 0; i < 4; i++) svc.recordSignInFailure('login', `acct-${i}`, '5.5.5.5');
    expect(allowed('fresh', '5.5.5.5')).toBe(false);
    clock.advanceSeconds(WINDOW / 1000 + 1);
    expect(allowed('fresh', '5.5.5.5')).toBe(true);
  });

  it('with no address (the dash) accounts do not share a per-address bucket', () => {
    const { svc, allowed } = service({
      maxAttemptsPerIp: 2,
      maxFailedLogins: 10,
      maxFailedLoginsPerAccount: 100,
    });
    for (let i = 0; i < 5; i++) svc.recordSignInFailure('password', 'user-a', '-');
    expect(allowed('user-b', '-')).toBe(true);
  });

  it('hitIp refuses once an address has made too many attempts on an endpoint', () => {
    const { svc } = service({ maxAttemptsPerIp: 2 });
    svc.hitIp('register', '1.2.3.4');
    svc.hitIp('register', '1.2.3.4');
    expect(() => {
      svc.hitIp('register', '1.2.3.4');
    }).toThrow(ApiException);
    expect(() => {
      svc.hitIp('register', '4.3.2.1');
    }).not.toThrow();
    expect(() => {
      svc.hitIp('reset', '1.2.3.4');
    }).not.toThrow();
  });
});

describe('RateLimitService.attempt: checks still running count against the limit (D-078)', () => {
  const held = () => {
    let release = (): void => undefined;
    const wait = new Promise<void>((resolve) => (release = resolve));
    return { wait, release };
  };

  it('admits only as many checks as failures remain, and frees the places when they settle', async () => {
    const { svc } = service();
    const gate = held();
    const running = [1, 2, 3].map(() => svc.attempt('login', 'acct', '1.1.1.1', () => gate.wait));
    await expect(
      svc.attempt('login', 'acct', '1.1.1.1', () => Promise.resolve()),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    gate.release();
    await Promise.all(running);
    await expect(
      svc.attempt('login', 'acct', '1.1.1.1', () => Promise.resolve('ok')),
    ).resolves.toBe('ok');
  });

  it('after the delay admits one check at a time', async () => {
    const { svc, clock } = service();
    for (let i = 0; i < 3; i++) svc.recordSignInFailure('login', 'acct', '1.1.1.1');
    clock.advanceSeconds(30);
    const gate = held();
    const first = svc.attempt('login', 'acct', '1.1.1.1', () => gate.wait);
    await expect(
      svc.attempt('login', 'acct', '1.1.1.1', () => Promise.resolve()),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    gate.release();
    await first;
  });

  it('gives the place back when the check throws', async () => {
    const { svc } = service();
    for (let i = 0; i < 5; i++) {
      await expect(
        svc.attempt('login', 'acct', '1.1.1.1', () => Promise.reject(new Error('database down'))),
      ).rejects.toThrow('database down');
    }
  });
});
