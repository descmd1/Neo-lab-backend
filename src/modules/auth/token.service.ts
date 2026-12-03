import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';

export const TOKEN_ISSUER = 'afro-inventory-backend';
export const TOKEN_AUDIENCE = 'afro-inventory-api';
const MAX_TOKEN_LENGTH = 2048;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What an access token asserts. It deliberately does NOT carry the role: the role, active status
 * and session state are read from the database on every request, so demoting or deactivating
 * someone, or logging a device out, takes effect immediately instead of when the token expires.
 */
export interface AccessClaims {
  userId: string;
  businessId: string;
  sessionId: string;
  deviceId: string;
}

export interface IssuedAccessToken {
  token: string;
  expiresAt: Date;
}

/** Short-lived signed access tokens: HS256 only, issuer and audience pinned, no `none`. */
@Injectable()
export class TokenService {
  private readonly key: Uint8Array;
  private readonly ttlSeconds: number;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.key = new TextEncoder().encode(config.auth.jwtSecret);
    this.ttlSeconds = config.auth.accessTokenTtlSeconds;
  }

  async issue(claims: AccessClaims): Promise<IssuedAccessToken> {
    const issuedAt = Math.floor(this.clock.now().getTime() / 1000);
    const expiresAtSeconds = issuedAt + this.ttlSeconds;
    const token = await new SignJWT({
      bid: claims.businessId,
      sid: claims.sessionId,
      did: claims.deviceId,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.userId)
      .setIssuer(TOKEN_ISSUER)
      .setAudience(TOKEN_AUDIENCE)
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAtSeconds)
      .setJti(randomUUID())
      .sign(this.key);
    return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
  }

  /** Returns the claims of a valid token, or undefined for any problem (never throws). */
  async verify(token: string): Promise<AccessClaims | undefined> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return undefined;
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: ['HS256'],
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
        currentDate: this.clock.now(),
        clockTolerance: 0,
        requiredClaims: ['sub', 'exp', 'iat', 'bid', 'sid', 'did'],
      });
      const { sub, bid, sid, did } = payload as Record<string, unknown>;
      if (![sub, bid, sid, did].every((v) => typeof v === 'string' && UUID_RE.test(v))) {
        return undefined;
      }
      return {
        userId: sub as string,
        businessId: bid as string,
        sessionId: sid as string,
        deviceId: did as string,
      };
    } catch {
      return undefined;
    }
  }
}
