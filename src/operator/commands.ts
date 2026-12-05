import type { ClientBase } from 'pg';
import { generateCode } from '../modules/auth/codes.js';
import { isEmail, normalizeEmail } from '../modules/auth/identifiers.js';
import { generateRegistrationCode } from '../modules/tenancy/registration-code.js';

/**
 * Operator commands: the things a person with database-owner access may do that the application
 * itself must never do (issue a registration code, recover an Owner's account). Every command
 *
 *  - runs in ONE transaction together with its audit rows, so an action without a record cannot
 *    happen and a record without an action cannot exist;
 *  - requires a written reason, which is stored in the append-only `operator_audit` table together
 *    with the operator's identity;
 *  - never stores or logs a code, password or hash outside the one-time value it returns.
 *
 * The functions take an already-connected client so tests drive them with a fake clock.
 */

export class OperatorError extends Error {}

export interface OperatorContext {
  client: ClientBase;
  /** who is running the command, e.g. `alice@ops-host` */
  operator: string;
  now: () => Date;
}

const MAX_TEXT = 200;
const MAX_REASON = 500;

function requireText(label: string, value: string | undefined, max: number): string {
  const text = (value ?? '').trim();
  if (text === '') throw new OperatorError(`${label} is required.`);
  if (text.length > max) throw new OperatorError(`${label} must be at most ${max} characters.`);
  return text;
}

async function inTransaction<T>(client: ClientBase, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function audit(
  ctx: OperatorContext,
  entry: {
    action: string;
    reason: string;
    businessId?: string;
    targetUserId?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await ctx.client.query(
    `INSERT INTO operator_audit (created_at, operator, action, reason, business_id, target_user_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      ctx.now(),
      requireText('operator', ctx.operator, MAX_TEXT),
      entry.action,
      entry.reason,
      entry.businessId ?? null,
      entry.targetUserId ?? null,
      JSON.stringify(entry.metadata ?? {}),
    ],
  );
}

// ------------------------------------------------------------------------------------------
// registration codes
// ------------------------------------------------------------------------------------------

export interface CreatedRegistrationInvite {
  id: string;
  /** shown once; only its hash is stored */
  code: string;
  expiresAt: Date;
}

export async function createRegistrationInvite(
  ctx: OperatorContext,
  input: { note: string; reason: string; email?: string; days: number },
): Promise<CreatedRegistrationInvite> {
  const note = requireText('note', input.note, MAX_TEXT);
  const reason = requireText('reason', input.reason, MAX_REASON);
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 90) {
    throw new OperatorError('days must be a whole number from 1 to 90.');
  }
  const boundEmail = input.email === undefined ? null : normalizeEmail(input.email);
  if (boundEmail !== null && !isEmail(boundEmail)) {
    throw new OperatorError('email is not a valid email address.');
  }
  const { code, hash } = generateRegistrationCode();
  const created = ctx.now();
  const expiresAt = new Date(created.getTime() + input.days * 86_400_000);

  const id = await inTransaction(ctx.client, async () => {
    const res = await ctx.client.query<{ id: string }>(
      `INSERT INTO registration_invite (token_hash, note, bound_email, created_by_operator, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [hash, note, boundEmail, ctx.operator, created, expiresAt],
    );
    const inviteId = res.rows[0]?.id ?? '';
    await audit(ctx, {
      action: 'operator.registration_invite_created',
      reason,
      metadata: {
        registrationInviteId: inviteId,
        note,
        emailBound: boundEmail !== null,
        expiresAt,
      },
    });
    return inviteId;
  });
  return { id, code, expiresAt };
}

export async function revokeRegistrationInvite(
  ctx: OperatorContext,
  input: { id: string; reason: string },
): Promise<void> {
  const reason = requireText('reason', input.reason, MAX_REASON);
  await inTransaction(ctx.client, async () => {
    const res = await ctx.client.query(
      `UPDATE registration_invite SET revoked_at = $2
        WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
      [input.id, ctx.now()],
    );
    if (res.rowCount !== 1) {
      throw new OperatorError('No such unused, unrevoked registration code.');
    }
    await audit(ctx, {
      action: 'operator.registration_invite_revoked',
      reason,
      metadata: { registrationInviteId: input.id },
    });
  });
}

export interface RegistrationInviteRow {
  id: string;
  note: string;
  emailBound: boolean;
  createdByOperator: string;
  createdAt: Date;
  expiresAt: Date;
  status: 'open' | 'used' | 'revoked' | 'expired';
}

/** Never returns a hash or a code (neither can be recovered from the database). */
export async function listRegistrationInvites(
  ctx: OperatorContext,
): Promise<RegistrationInviteRow[]> {
  const res = await ctx.client.query<{
    id: string;
    note: string;
    bound_email: string | null;
    created_by_operator: string;
    created_at: Date;
    expires_at: Date;
    used_at: Date | null;
    revoked_at: Date | null;
  }>(
    `SELECT id, note, bound_email, created_by_operator, created_at, expires_at, used_at, revoked_at
       FROM registration_invite ORDER BY created_at DESC LIMIT 200`,
  );
  const now = ctx.now();
  return res.rows.map((r) => ({
    id: r.id,
    note: r.note,
    emailBound: r.bound_email !== null,
    createdByOperator: r.created_by_operator,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    status:
      r.used_at !== null
        ? 'used'
        : r.revoked_at !== null
          ? 'revoked'
          : r.expires_at <= now
            ? 'expired'
            : 'open',
  }));
}

// ------------------------------------------------------------------------------------------
// Owner recovery
// ------------------------------------------------------------------------------------------

export interface OwnerResetIssued {
  /** shown once; the Owner enters it at POST /auth/reset-password together with a new password */
  code: string;
  expiresAt: Date;
  businessId: string;
  businessName: string;
  ownerUserId: string;
  ownerName: string;
}

/**
 * Issues a one-time reset code for a business Owner. The operator never learns or sets the
 * password: the Owner chooses it, using the code, through the normal reset endpoint (which also
 * signs every device out). Only an Owner can be targeted; managers and attendants are reset by
 * their Owner or Manager through the staff API.
 */
export async function issueOwnerResetCode(
  ctx: OperatorContext,
  input: { email: string; reason: string; verifiedBy: string; ttlHours: number },
): Promise<OwnerResetIssued> {
  const reason = requireText('reason', input.reason, MAX_REASON);
  const verifiedBy = requireText('verified-by', input.verifiedBy, MAX_TEXT);
  if (!Number.isInteger(input.ttlHours) || input.ttlHours < 1 || input.ttlHours > 168) {
    throw new OperatorError('ttlHours must be a whole number from 1 to 168.');
  }
  const email = normalizeEmail(requireText('email', input.email, 254));

  // refusals are recorded too, in their own committed transaction (an attempt is itself an event)
  const refuse = async (
    why: 'no_such_account' | 'not_an_owner' | 'owner_deactivated',
    target?: { businessId: string; userId: string },
  ): Promise<never> => {
    await inTransaction(ctx.client, async () => {
      await audit(ctx, {
        action: 'operator.owner_reset_refused',
        reason,
        ...(target === undefined
          ? {}
          : { businessId: target.businessId, targetUserId: target.userId }),
        metadata: { why, verifiedBy },
      });
    });
    throw new OperatorError(
      why === 'no_such_account'
        ? 'No account uses that email address.'
        : why === 'not_an_owner'
          ? 'That account is not a business Owner. Staff are reset by their Owner or Manager.'
          : 'That Owner account is deactivated.',
    );
  };

  const found = await ctx.client.query<{ business_id: string; user_id: string }>(
    'SELECT business_id, user_id FROM auth_resolve_login($1)',
    [email],
  );
  const hit = found.rows[0];
  if (hit === undefined) return refuse('no_such_account');
  const target = { businessId: hit.business_id, userId: hit.user_id };

  const { code, hash } = generateCode('rst', target.businessId);
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + input.ttlHours * 3_600_000);

  // `true` makes the setting transaction-local, exactly like Database.withBusiness
  type Outcome =
    | { ok: true; businessName: string; ownerName: string }
    | { ok: false; why: 'not_an_owner' | 'owner_deactivated' };
  const outcome = await inTransaction<Outcome>(ctx.client, async () => {
    await ctx.client.query(`SELECT set_config('app.business_id', $1, true)`, [target.businessId]);
    const user = await ctx.client.query<{
      role: string;
      status: string;
      display_name: string;
      business_name: string;
    }>(
      `SELECT u.role, u.status, u.display_name, b.name AS business_name
         FROM app_user u JOIN business b ON b.id = u.business_id
        WHERE u.id = $1`,
      [target.userId],
    );
    const row = user.rows[0];
    if (row?.role !== 'owner') return { ok: false, why: 'not_an_owner' };
    if (row.status !== 'active') return { ok: false, why: 'owner_deactivated' };

    // any earlier unused code for this Owner is spent: one live recovery code at a time
    const spent = await ctx.client.query(
      `UPDATE password_reset SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
      [target.userId, now],
    );
    const reset = await ctx.client.query<{ id: string }>(
      `INSERT INTO password_reset
         (business_id, user_id, token_hash, created_by, issued_by_operator, created_at, expires_at)
       VALUES ($1, $2, $3, NULL, true, $4, $5) RETURNING id`,
      [target.businessId, target.userId, hash, now, expiresAt],
    );
    const resetId = reset.rows[0]?.id ?? '';
    // visible inside the business's own audit trail as well as the operator's
    await ctx.client.query(
      `INSERT INTO audit_log (business_id, actor_user_id, action, outcome, target_user_id, metadata, created_at)
       VALUES ($1, NULL, 'operator.owner_reset_code_issued', 'success', $2, $3, $4)`,
      [
        target.businessId,
        target.userId,
        JSON.stringify({ passwordResetId: resetId, expiresAt }),
        now,
      ],
    );
    await audit(ctx, {
      action: 'operator.owner_reset_code_issued',
      reason,
      businessId: target.businessId,
      targetUserId: target.userId,
      metadata: {
        passwordResetId: resetId,
        verifiedBy,
        expiresAt,
        spentEarlierCodes: spent.rowCount ?? 0,
      },
    });
    return { ok: true, businessName: row.business_name, ownerName: row.display_name };
  });
  if (!outcome.ok) return refuse(outcome.why, target);
  return {
    code,
    expiresAt,
    businessId: target.businessId,
    businessName: outcome.businessName,
    ownerUserId: target.userId,
    ownerName: outcome.ownerName,
  };
}
