import { Inject, Injectable } from '@nestjs/common';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { ApiException } from '../../platform/http/errors.js';

/** What a verified Google ID token says about the person. */
export interface GoogleIdentity {
  /** lower-cased; Google has verified the person controls it */
  email: string;
  /** Google's stable account id */
  subject: string;
  /** the name on the Google account, if it has one */
  name: string | undefined;
}

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

const invalidToken = (): ApiException =>
  new ApiException('invalid_credentials', 'Google sign-in did not work. Please try again.');

/**
 * Checks a Google ID token (from Google Identity Services in the browser) the way Google documents:
 * signature against Google's published keys, issuer, audience (one of our client ids), expiry, and a
 * verified email. Nothing from the token is trusted before these checks pass (D-091).
 */
@Injectable()
export class GoogleIdTokenVerifier {
  private readonly keys: ReturnType<typeof createRemoteJWKSet> | undefined;
  private readonly clientIds: string[];

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.clientIds = config.auth.google.clientIds;
    this.keys =
      this.clientIds.length === 0
        ? undefined
        : createRemoteJWKSet(new URL(config.auth.google.jwksUrl), { timeoutDuration: 5000 });
  }

  get enabled(): boolean {
    return this.keys !== undefined;
  }

  async verify(idToken: string): Promise<GoogleIdentity> {
    if (this.keys === undefined) {
      throw new ApiException('service_unavailable', 'Google sign-in is not set up on this server.');
    }
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(idToken, this.keys, {
        issuer: GOOGLE_ISSUERS,
        audience: this.clientIds,
        algorithms: ['RS256'],
        currentDate: this.clock.now(),
        clockTolerance: 60,
      }));
    } catch (err) {
      // Google's key server could not be reached: not the person's fault, so say so
      if (err instanceof joseErrors.JWKSTimeout || isFetchFailure(err)) {
        throw new ApiException(
          'service_unavailable',
          'Google could not be reached. Please try again.',
        );
      }
      throw invalidToken();
    }
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    // an unverified address could belong to someone else: never sign anyone in with it
    if (email === '' || payload.email_verified !== true || typeof payload.sub !== 'string') {
      throw invalidToken();
    }
    const name = typeof payload.name === 'string' ? payload.name.trim().slice(0, 200) : '';
    return { email, subject: payload.sub, name: name === '' ? undefined : name };
  }
}

function isFetchFailure(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof Error && err.name === 'AbortError');
}
