import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException } from '../../platform/http/errors.js';
import { generateRegistrationCode, parseRegistrationCode } from './registration-code.js';

export const DEFAULT_INVITE_DAYS = 14;
export const MIN_INVITE_DAYS = 1;
export const MAX_INVITE_DAYS = 90;
const DAY_MS = 86_400_000;

export type InviteStatus = 'UNUSED' | 'USED' | 'EXPIRED' | 'REVOKED';

export interface InviteRecord {
  id: string;
  email: string;
  note: string;
  issuedBy: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  status: InviteStatus;
}

/** USED wins over REVOKED wins over EXPIRED: a spent code stays USED whatever happens later. */
export function inviteStatus(
  row: { used_at: Date | null; revoked_at: Date | null; expires_at: Date },
  now: Date,
): InviteStatus {
  if (row.used_at !== null) return 'USED';
  if (row.revoked_at !== null) return 'REVOKED';
  return row.expires_at <= now ? 'EXPIRED' : 'UNUSED';
}

const INVITE_COLUMNS = [
  'id',
  'bound_email',
  'note',
  'created_by_operator',
  'created_at',
  'expires_at',
  'used_at',
  'revoked_at',
] as const;

function toRecord(
  r: {
    id: string;
    bound_email: string | null;
    note: string;
    created_by_operator: string;
    created_at: Date;
    expires_at: Date;
    used_at: Date | null;
    revoked_at: Date | null;
  },
  now: Date,
): InviteRecord {
  return {
    id: r.id,
    email: r.bound_email ?? '',
    note: r.note,
    issuedBy: r.created_by_operator,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at,
    revokedAt: r.revoked_at,
    status: inviteStatus(r, now),
  };
}

/**
 * Invite-only registration (pilot). An operator issues a code with the `operator` command; the
 * application can only check it and mark it used. To open registration to the public later, this
 * is the one class to replace: `check` becomes "verify the email address was confirmed" and
 * `consume` becomes a no-op. Nothing else in sign-up depends on how permission was granted.
 */
@Injectable()
export class RegistrationInviteService {
  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Read-only check, run before any expensive or revealing work (so a stranger without a code
   * learns nothing, not even whether an email address is already registered).
   * Wrong, revoked and email-mismatched codes all answer `invalid_code`, so a code cannot be probed.
   */
  async check(code: string, email: string): Promise<{ id: string }> {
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
    // the email binding is mandatory: a code with none (legacy row) is never accepted
    if (row.bound_email === null || row.bound_email !== email) {
      throw new ApiException('invalid_code');
    }
    return { id: row.id };
  }

  /**
   * Spends the code inside the sign-up transaction. One atomic UPDATE, so two sign-ups racing
   * with the same code cannot both succeed, and a sign-up that fails later rolls the spend back.
   */
  async consume(trx: Tx, id: string, businessId: string): Promise<void> {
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

  /**
   * Issues an email-bound code inside the caller's transaction (the operator API writes the signed
   * audit row in the same one). Same rules as the `operator` command: a mandatory email binding,
   * 1 to 90 days, a random 256-bit secret of which only the SHA-256 is stored. The plaintext is
   * returned once and never kept.
   */
  async issue(
    trx: Tx,
    input: {
      id: string;
      email: string;
      days: number;
      note: string;
      operatorId: string;
      operatorHandle: string;
      at: Date;
    },
  ): Promise<{ code: string; expiresAt: Date }> {
    if (
      !Number.isInteger(input.days) ||
      input.days < MIN_INVITE_DAYS ||
      input.days > MAX_INVITE_DAYS
    ) {
      throw new ApiException(
        'validation_failed',
        'validityDays must be a whole number from 1 to 90.',
      );
    }
    const { code, hash } = generateRegistrationCode();
    const expiresAt = new Date(input.at.getTime() + input.days * DAY_MS);
    await trx
      .insertInto('registration_invite')
      .values({
        id: input.id,
        token_hash: hash,
        note: input.note,
        bound_email: input.email,
        created_by_operator: input.operatorHandle,
        created_by_operator_id: input.operatorId,
        created_at: input.at,
        expires_at: expiresAt,
      })
      .execute();
    return { code, expiresAt };
  }

  /** Revokes an unused, unrevoked, unexpired code. 404 when there is none, 409 when it is not eligible. */
  async revoke(trx: Tx, id: string, at: Date): Promise<void> {
    const done = await trx
      .updateTable('registration_invite')
      .set({ revoked_at: at })
      .where('id', '=', id)
      .where('used_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', at)
      .returning('id')
      .executeTakeFirst();
    if (done !== undefined) return;
    const exists = await trx
      .selectFrom('registration_invite')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (exists === undefined) throw new ApiException('not_found');
    throw new ApiException('conflict', 'Only an unused, unexpired invitation can be revoked.');
  }

  async find(trx: Tx, id: string, now: Date): Promise<InviteRecord> {
    const row = await trx
      .selectFrom('registration_invite')
      .select(INVITE_COLUMNS)
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined) throw new ApiException('not_found');
    return toRecord(row, now);
  }

  /** Newest first. Never selects the hash, so nothing secret can leave through here. */
  async list(
    trx: Tx,
    page: number,
    pageSize: number,
    now: Date,
  ): Promise<{ items: InviteRecord[]; total: number }> {
    const total = await trx
      .selectFrom('registration_invite')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    const rows = await trx
      .selectFrom('registration_invite')
      .select(INVITE_COLUMNS)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .execute();
    return { items: rows.map((r) => toRecord(r, now)), total: Number(total.n) };
  }
}
