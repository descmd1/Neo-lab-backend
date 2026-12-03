import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';
import { AttemptLimiter } from './attempt-limiter.js';

/**
 * Brute-force protection for the unauthenticated endpoints (see AttemptLimiter for its limits).
 *
 *  - Wrong passwords are counted per login identifier and per client address. After
 *    `maxFailedLogins` failures for one identifier (or `maxAttemptsPerIp` from one address) inside
 *    the window, further attempts get 429 until the window passes, even with the right password.
 *  - Registration, invite acceptance, reset and refresh are counted per address.
 * The identifier is hashed before it is used as a key, so no email or phone is kept in memory.
 */
@Injectable()
export class RateLimitService {
  private readonly limiter: AttemptLimiter;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) clock: Clock,
  ) {
    this.limiter = new AttemptLimiter(clock, config.auth.attemptWindowSeconds * 1000);
  }

  /** Counts one attempt from this address on an endpoint and refuses when it is too many. */
  hitIp(scope: string, ip: string): void {
    const key = `${scope}:ip:${ip}`;
    if (this.limiter.isLimited(key, this.config.auth.maxAttemptsPerIp)) {
      throw new ApiException('rate_limited');
    }
    this.limiter.record(key);
  }

  /** Throws 429 if sign-in is currently locked for this key or address. Does not count. */
  assertSignInAllowed(scope: string, subjectKey: string, ip: string): void {
    if (
      this.limiter.isLimited(`${scope}:fail:${subjectKey}`, this.config.auth.maxFailedLogins) ||
      this.limiter.isLimited(`${scope}:failip:${ip}`, this.config.auth.maxAttemptsPerIp)
    ) {
      throw new ApiException('rate_limited');
    }
  }

  recordSignInFailure(scope: string, subjectKey: string, ip: string): void {
    this.limiter.record(`${scope}:fail:${subjectKey}`);
    this.limiter.record(`${scope}:failip:${ip}`);
  }

  clearSignInFailures(scope: string, subjectKey: string): void {
    this.limiter.clear(`${scope}:fail:${subjectKey}`);
  }
}
