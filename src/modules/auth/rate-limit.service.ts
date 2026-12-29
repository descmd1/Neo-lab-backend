import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';
import { AttemptLimiter } from './attempt-limiter.js';

/** First delay once the failure limit is reached; it doubles with each further failure. */
export const BASE_DELAY_MS = 30_000;
/** How long an address that signed in successfully stays "familiar" for that account. */
export const KNOWN_ADDRESS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long to refuse the next attempt, given how many failures have happened. Pure so the
 * schedule is unit-testable: below the limit there is no delay; at the limit it is BASE_DELAY_MS,
 * then doubles for each further failure, and never exceeds the window (the failures themselves
 * age out of the window, so the delay cannot last longer than that anyway).
 */
export function delayAfterFailures(failures: number, limit: number, windowMs: number): number {
  if (failures < limit) return 0;
  return Math.min(windowMs, BASE_DELAY_MS * 2 ** Math.min(failures - limit, 30));
}

/**
 * Brute-force protection for the unauthenticated endpoints (see AttemptLimiter for its limits).
 *
 * Wrong passwords are counted at three levels, and the design goal is that a stranger guessing at
 * someone's account slows down the stranger, not the account's owner:
 *
 *  1. per account AND client address (`maxFailedLogins`, default 5): after that many failures from
 *     one address for one account, that pair is refused for a progressively longer delay
 *     (30 s, 1 min, 2 min, ... up to the window). Another address is unaffected, so an attacker
 *     elsewhere cannot lock the owner out.
 *  2. per account across all addresses (`maxFailedLoginsPerAccount`, default 50): a distributed
 *     guessing attempt. Past this, addresses that have NOT signed in to that account recently are
 *     refused with the same progressive delay; addresses that have (within 30 days) still can.
 *  3. per client address (`maxAttemptsPerIp`, default 30) across all accounts, with a flat window.
 *
 * Attempts refused by a delay are not counted, so hammering a locked pair does not extend its delay.
 * Registration, invite acceptance, reset and refresh are counted per address only.
 * Identifiers are hashed before use as keys, so no email or phone is kept in memory.
 */
@Injectable()
export class RateLimitService {
  private readonly limiter: AttemptLimiter;
  private readonly known: AttemptLimiter;
  private readonly windowMs: number;
  /** attempts admitted and not yet decided, per counter key (D-078) */
  private readonly pending = new Map<string, number>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.windowMs = config.auth.attemptWindowSeconds * 1000;
    this.limiter = new AttemptLimiter(clock, this.windowMs);
    this.known = new AttemptLimiter(clock, KNOWN_ADDRESS_MS);
  }

  /** Counts one attempt from this address on an endpoint and refuses when it is too many. */
  hitIp(scope: string, ip: string): void {
    const key = `${scope}:ip:${ip}`;
    if (this.limiter.isLimited(key, this.config.auth.maxAttemptsPerIp)) {
      throw new ApiException('rate_limited');
    }
    this.limiter.record(key);
  }

  /**
   * Throws 429 if this attempt must wait. Does not count the attempt. `ip` '-' means "no address".
   * Attempts still being checked count as if they will fail, so parallel requests cannot all pass
   * before the first failure is recorded.
   */
  assertSignInAllowed(scope: string, subjectKey: string, ip: string): void {
    const a = this.config.auth;
    const ipKey = `${scope}:failip:${ip}`;
    if (ip !== '-' && this.limiter.count(ipKey) + this.inFlight(ipKey) >= a.maxAttemptsPerIp) {
      throw new ApiException('rate_limited');
    }
    if (this.mustWait(`${scope}:fail:${subjectKey}:${ip}`, a.maxFailedLogins)) {
      throw new ApiException('rate_limited');
    }
    const familiar = this.known.isLimited(`${scope}:known:${subjectKey}:${ip}`, 1);
    if (!familiar && this.mustWait(`${scope}:fail:${subjectKey}`, a.maxFailedLoginsPerAccount)) {
      throw new ApiException('rate_limited');
    }
  }

  /**
   * Checks the limits and reserves a place for one secret check, in one synchronous step, then runs
   * it. Record a failure inside `run`; the reservation is dropped when `run` settles.
   */
  async attempt<T>(
    scope: string,
    subjectKey: string,
    ip: string,
    run: () => Promise<T>,
  ): Promise<T> {
    this.assertSignInAllowed(scope, subjectKey, ip);
    const keys = [`${scope}:fail:${subjectKey}:${ip}`, `${scope}:fail:${subjectKey}`];
    if (ip !== '-') keys.push(`${scope}:failip:${ip}`);
    for (const k of keys) this.pending.set(k, this.inFlight(k) + 1);
    try {
      return await run();
    } finally {
      for (const k of keys) {
        const left = this.inFlight(k) - 1;
        if (left > 0) this.pending.set(k, left);
        else this.pending.delete(k);
      }
    }
  }

  recordSignInFailure(scope: string, subjectKey: string, ip: string): void {
    this.limiter.record(`${scope}:fail:${subjectKey}:${ip}`);
    this.limiter.record(`${scope}:fail:${subjectKey}`);
    if (ip !== '-') this.limiter.record(`${scope}:failip:${ip}`);
  }

  /**
   * A correct password: forget this address's failures for the account and remember the address
   * as familiar. The account-wide count is left to age out, so a success does not hand a
   * distributed attacker a fresh allowance.
   */
  clearSignInFailures(scope: string, subjectKey: string, ip: string): void {
    this.limiter.clear(`${scope}:fail:${subjectKey}:${ip}`);
    this.known.record(`${scope}:known:${subjectKey}:${ip}`);
  }

  private inFlight(key: string): number {
    return this.pending.get(key) ?? 0;
  }

  private mustWait(key: string, limit: number): boolean {
    const failures = this.limiter.count(key);
    const pending = this.inFlight(key);
    // below the limit: no more may be in progress than failures remain
    if (failures < limit) return failures + pending >= limit;
    // past the limit one attempt at a time is admitted, and only after the delay
    if (pending > 0) return true;
    const last = this.limiter.lastEventAt(key);
    if (last === undefined) return false;
    const delay = delayAfterFailures(failures, limit, this.windowMs);
    return this.clock.now().getTime() < last + delay;
  }
}
