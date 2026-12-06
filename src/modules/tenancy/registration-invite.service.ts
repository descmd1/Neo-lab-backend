import { Inject, Injectable } from '@nestjs/common';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { parseRegistrationCode } from './registration-code.js';

/**
 * Invite-only registration (pilot). An operator issues a code with the `operator` command; the
 * application can only check it and mark it used. To open registration to the public later, this
 * is the one class to replace: `check` becomes "verify the email address was confirmed" and
 * `consume` becomes a no-op. Nothing else in sign-up depends on how permission was granted.
 */
/** Stands in for a registration_invite id when the demo code was used (nothing to spend). */
export const DEMO_REGISTRATION_ID = 'demo';

function sameCode(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

@Injectable()
export class RegistrationInviteService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Read-only check, run before any expensive or revealing work (so a stranger without a code
   * learns nothing, not even whether an email address is already registered).
   * Wrong, revoked and email-mismatched codes all answer `invalid_code`, so a code cannot be probed.
   */
  async check(code: string, email: string): Promise<{ id: string }> {
    // demo/development only (AUTH_DEMO_REGISTRATION_CODE; refused by config in staging/production)
    const demo = this.config.auth.demoRegistrationCode;
    if (demo !== undefined && sameCode(code.trim(), demo)) return { id: DEMO_REGISTRATION_ID };
    const hash = parseRegistrationCode(code);
    if (hash === undefined) throw new ApiException('invalid_code');
    // a throw-away tenant scope: the table is global, but every query still runs in a transaction
    const row = await this.db.withBusiness(randomUUID(), (trx) =>
      trx
        .selectFrom('registration_invite')
        .select(['id', 'bound_email', 'expires_at', 'revoked_at', 'used_at'])
        .where('token_hash', '=', hash)
        .executeTakeFirst(),
    );
    if (row === undefined || row.revoked_at !== null) throw new ApiException('invalid_code');
    if (row.used_at !== null) throw new ApiException('code_used');
    if (row.expires_at <= this.clock.now()) throw new ApiException('code_expired');
    if (row.bound_email !== null && row.bound_email !== email) {
      throw new ApiException('invalid_code');
    }
    return { id: row.id };
  }

  /**
   * Spends the code inside the sign-up transaction. One atomic UPDATE, so two sign-ups racing
   * with the same code cannot both succeed, and a sign-up that fails later rolls the spend back.
   */
  async consume(trx: Tx, id: string, businessId: string): Promise<void> {
    if (id === DEMO_REGISTRATION_ID) return; // the demo code is reusable
    const now = this.clock.now();
    const spent = await trx
      .updateTable('registration_invite')
      .set({ used_at: now, used_business_id: businessId })
      .where('id', '=', id)
      .where('used_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .returning('id')
      .executeTakeFirst();
    if (spent === undefined) throw new ApiException('invalid_code');
  }
}
