import { randomUUID } from 'node:crypto';
import type { ClientBase } from 'pg';
import { generateCode } from '../modules/auth/codes.js';
import { isEmail, normalizeEmail } from '../modules/auth/identifiers.js';
import { newOperatorTemporaryPassword } from '../modules/auth/operator-temporary-password.js';
import { generateRegistrationCode } from '../modules/tenancy/registration-code.js';
import {
  canonicalJson,
  fingerprintOf,
  isOperatorPublicKey,
  sha256Hex,
  signText,
  verifyText,
  type OperatorKey,
} from './keys.js';

/**
 * Operator commands: the things a person with database access may do that the application itself
 * must never do (issue a registration code, recover an Owner's account, add an operator).
 *
 *  - Every command except the one-time bootstrap is run by an AUTHENTICATED operator: the person
 *    supplies their own signing key, and the action is signed with it. The shared database
 *    credential only gives a connection; it does not identify anyone.
 *  - Recovering an Owner needs TWO different operators: one requests, a different one approves.
 *    The database itself refuses an approval by the requester, and refuses to store an
 *    operator-issued reset code that does not belong to an approved request. If there is no
 *    second operator the request simply waits (and expires); nothing bypasses it.
 *  - Every command runs in ONE transaction together with its audit rows, requires a written
 *    reason, and stores a signed copy of what was done in the append-only `operator_audit`.
 *  - A code, password or hash is never stored or logged outside the one-time value returned.
 *
 * The functions take an already-connected client so tests drive them with a fake clock.
 */

export class OperatorError extends Error {}

export interface OperatorContext {
  client: ClientBase;
  /** the machine the command ran on, e.g. `ops-host`; informational, NOT an identity */
  origin: string;
  now: () => Date;
  /** the operator's own signing key (absent only for the one-time bootstrap and read-only checks) */
  key?: OperatorKey;
  /** Argon2id hashing for dashboard passwords (the command line builds it from the same PasswordService) */
  hashPassword?: (password: string) => Promise<string>;
}

export interface Actor {
  id: string;
  handle: string;
  displayName: string;
}

const MAX_TEXT = 200;
const MAX_REASON = 500;
const HANDLE_RE = /^[a-z][a-z0-9._-]{2,39}$/;
export const REQUEST_TTL_HOURS = 24;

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

// ------------------------------------------------------------------------------------------
// audit and authentication
// ------------------------------------------------------------------------------------------

export interface AuditEntry {
  action: string;
  reason: string;
  outcome: string;
  businessId?: string;
  targetUserId?: string;
  channel?: string;
  requestId?: string;
  coOperatorId?: string;
  metadata?: Record<string, unknown>;
}

/** The text an operator signs for an audit row. `verifyOperatorAudit` rebuilds and compares it. */
export function auditPayload(
  actor: Actor | null,
  entry: AuditEntry,
  at: Date,
  nonce: string,
): Record<string, unknown> {
  return {
    v: 1,
    // makes every signature unique, so a signed row cannot be replayed or duplicated
    nonce,
    at,
    action: entry.action,
    reason: entry.reason,
    outcome: entry.outcome,
    operatorId: actor?.id ?? null,
    coOperatorId: entry.coOperatorId ?? null,
    businessId: entry.businessId ?? null,
    targetUserId: entry.targetUserId ?? null,
    channel: entry.channel ?? null,
    requestId: entry.requestId ?? null,
    metadata: entry.metadata ?? {},
  };
}

async function record(ctx: OperatorContext, actor: Actor | null, entry: AuditEntry): Promise<void> {
  const at = ctx.now();
  let signedPayload: string | null = null;
  let signature: string | null = null;
  if (actor !== null) {
    if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
    signedPayload = canonicalJson(auditPayload(actor, entry, at, randomUUID()));
    signature = signText(ctx.key, signedPayload);
  }
  await ctx.client.query(
    `INSERT INTO operator_audit
       (created_at, operator, action, reason, business_id, target_user_id, metadata,
        operator_id, co_operator_id, verification_channel, outcome, request_id, signed_payload, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      at,
      requireText('origin', ctx.origin, MAX_TEXT),
      entry.action,
      entry.reason,
      entry.businessId ?? null,
      entry.targetUserId ?? null,
      JSON.stringify(entry.metadata ?? {}),
      actor?.id ?? null,
      entry.coOperatorId ?? null,
      entry.channel ?? null,
      entry.outcome,
      entry.requestId ?? null,
      signedPayload,
      signature,
    ],
  );
}

/**
 * Identifies the person: their key must match an ACTIVE registered operator. An unknown or
 * disabled key is refused and the refusal is recorded (without a signature, nobody is identified).
 */
async function authenticate(ctx: OperatorContext): Promise<Actor> {
  const key = ctx.key;
  if (key === undefined) throw new OperatorError('This command needs an operator key (--key).');
  const found = await ctx.client.query<{
    id: string;
    handle: string;
    display_name: string;
    status: string;
    public_key: string;
  }>(
    'SELECT id, handle, display_name, status, public_key FROM operator_account WHERE fingerprint = $1',
    [key.fingerprint],
  );
  const row = found.rows[0];
  // proof of possession: the key must be able to sign, and the signature must verify against the
  // REGISTERED public key (a copied public key alone proves nothing)
  const challenge = randomUUID();
  const proven =
    row !== undefined && verifyText(row.public_key, challenge, signText(key, challenge));
  if (row === undefined || row.status !== 'active' || !proven) {
    await inTransaction(ctx.client, () =>
      record(ctx, null, {
        action: 'operator.authentication_refused',
        reason: 'The key is not an active registered operator key',
        outcome: 'refused',
        metadata: {
          fingerprint: key.fingerprint,
          why:
            row === undefined
              ? 'unknown_key'
              : row.status !== 'active'
                ? 'operator_disabled'
                : 'key_not_proven',
        },
      }),
    );
    throw new OperatorError('That key does not belong to an active operator.');
  }
  return { id: row.id, handle: row.handle, displayName: row.display_name };
}

async function refuse(
  ctx: OperatorContext,
  actor: Actor,
  entry: AuditEntry,
  message: string,
): Promise<never> {
  await inTransaction(ctx.client, () => record(ctx, actor, { ...entry, outcome: 'refused' }));
  throw new OperatorError(message);
}

// ------------------------------------------------------------------------------------------
// operator accounts
// ------------------------------------------------------------------------------------------

export interface OperatorRow {
  id: string;
  handle: string;
  displayName: string;
  fingerprint: string;
  status: 'active' | 'disabled';
  addedVia: 'bootstrap' | 'approved_request';
  createdAt: Date;
}

export async function listOperators(ctx: OperatorContext): Promise<OperatorRow[]> {
  const res = await ctx.client.query<{
    id: string;
    handle: string;
    display_name: string;
    fingerprint: string;
    status: 'active' | 'disabled';
    added_via: 'bootstrap' | 'approved_request';
    created_at: Date;
  }>(
    'SELECT id, handle, display_name, fingerprint, status, added_via, created_at FROM operator_account ORDER BY created_at, handle',
  );
  return res.rows.map((r) => ({
    id: r.id,
    handle: r.handle,
    displayName: r.display_name,
    fingerprint: r.fingerprint,
    status: r.status,
    addedVia: r.added_via,
    createdAt: r.created_at,
  }));
}

interface NewOperator {
  handle: string;
  displayName: string;
  publicKey: string;
  fingerprint: string;
}

function validateNewOperator(input: {
  handle: string;
  displayName: string;
  publicKey: string;
  fingerprint: string;
}): NewOperator {
  const handle = requireText('handle', input.handle, 40);
  if (!HANDLE_RE.test(handle)) {
    throw new OperatorError(
      'handle must be 3 to 40 characters: lower-case letters, digits, dot, dash or underscore, starting with a letter.',
    );
  }
  const displayName = requireText('name', input.displayName, 100);
  const publicKey = requireText('public key', input.publicKey, 200);
  if (!isOperatorPublicKey(publicKey)) {
    throw new OperatorError('That is not an Ed25519 operator public key.');
  }
  const fingerprint = requireText('fingerprint', input.fingerprint, 64).toLowerCase();
  if (fingerprint !== fingerprintOf(publicKey)) {
    throw new OperatorError(
      'The fingerprint does not match the public key. Compare it with the one the new operator read out.',
    );
  }
  return { handle, displayName, publicKey, fingerprint };
}

/**
 * The one moment the shared database credential is enough: registering the FIRST TWO operators
 * when the system is installed. Closed as soon as two accounts exist (even if one is later
 * disabled), because from then on a new operator needs two existing operators to agree. Each
 * person generates their own key and confirms their own fingerprint; nobody types anyone's key
 * for them without the fingerprint check.
 */
export async function bootstrapOperator(
  ctx: OperatorContext,
  input: {
    handle: string;
    displayName: string;
    publicKey: string;
    fingerprint: string;
    reason: string;
  },
): Promise<OperatorRow> {
  const reason = requireText('reason', input.reason, MAX_REASON);
  const op = validateNewOperator(input);
  await inTransaction(ctx.client, async () => {
    // serialise two people bootstrapping at once
    await ctx.client.query('LOCK TABLE operator_account IN SHARE ROW EXCLUSIVE MODE');
    const n = await ctx.client.query<{ n: string }>('SELECT count(*) AS n FROM operator_account');
    if (Number(n.rows[0]?.n ?? '0') >= 2) {
      throw new OperatorError(
        'Bootstrap is closed: two operators already exist. A new operator needs two existing operators to agree (account request-add, then account approve-add).',
      );
    }
    const created = await ctx.client.query<{ id: string }>(
      `INSERT INTO operator_account (handle, display_name, public_key, fingerprint, created_at, added_via)
       VALUES ($1, $2, $3, $4, $5, 'bootstrap') RETURNING id`,
      [op.handle, op.displayName, op.publicKey, op.fingerprint, ctx.now()],
    );
    await record(ctx, null, {
      action: 'operator.account_bootstrapped',
      reason,
      outcome: 'success',
      metadata: { operatorId: created.rows[0]?.id, handle: op.handle, fingerprint: op.fingerprint },
    });
  });
  const all = await listOperators(ctx);
  const row = all.find((o) => o.handle === op.handle);
  if (row === undefined) throw new OperatorError('Bootstrap failed.');
  return row;
}

export async function disableOperator(
  ctx: OperatorContext,
  input: { handle: string; reason: string },
): Promise<void> {
  const actor = await authenticate(ctx);
  const reason = requireText('reason', input.reason, MAX_REASON);
  // Disabling fails safe (fewer people can act; recoveries wait), so one operator may do it, for
  // a lost or compromised key. Re-enabling does not exist; a new key goes through two operators.
  await inTransaction(ctx.client, async () => {
    // D-088: wait for a dashboard sign-in under way, so that its session is ended below too
    await ctx.client.query(
      `SELECT 1 FROM operator_credential c JOIN operator_account a ON a.id = c.operator_id
        WHERE a.handle = $1 FOR UPDATE OF c`,
      [input.handle],
    );
    const res = await ctx.client.query<{ id: string; fingerprint: string }>(
      `UPDATE operator_account SET status = 'disabled', disabled_at = $2
        WHERE handle = $1 AND status = 'active' RETURNING id, fingerprint`,
      [input.handle, ctx.now()],
    );
    const target = res.rows[0];
    if (target === undefined) throw new OperatorError('No active operator has that handle.');
    // dashboard sessions end at once (the API also re-checks the account on every request)
    await ctx.client.query(
      `UPDATE operator_session SET revoked_at = $2, revoked_reason = 'operator_disabled'
        WHERE operator_id = $1 AND revoked_at IS NULL`,
      [target.id, ctx.now()],
    );
    await record(ctx, actor, {
      action: 'operator.account_disabled',
      reason,
      outcome: 'success',
      metadata: { operatorId: target.id, handle: input.handle, fingerprint: target.fingerprint },
    });
  });
}

/**
 * Gives an operator dashboard sign-in (D-071), or resets it: sets the email and a TEMPORARY password
 * (printed once by the caller, never stored in plaintext), clears any authenticator and recovery codes,
 * and ends every dashboard session. The operator must choose their own password and enrol a new
 * authenticator at their next sign-in. This one command covers first provisioning, a forgotten password
 * and a lost authenticator. It is run by an authenticated operator (their key signs the audit row); the
 * target may be themselves (first provisioning) or a colleague. Resetting a COLLEAGUE is recorded with
 * both identities; see D-071 for why that is an accepted, documented risk.
 */
export async function setOperatorCredentials(
  ctx: OperatorContext,
  input: { handle: string; email: string; reason: string },
): Promise<{ temporaryPassword: string; operatorId: string; reset: boolean }> {
  const actor = await authenticate(ctx);
  const reason = requireText('reason', input.reason, MAX_REASON);
  const email = normalizeEmail(requireText('email', input.email, 254));
  if (!isEmail(email)) throw new OperatorError('email is not a valid email address.');
  if (ctx.hashPassword === undefined) throw new OperatorError('Password hashing is not available.');
  const temporaryPassword = newOperatorTemporaryPassword();
  const hash = await ctx.hashPassword(temporaryPassword);
  const now = ctx.now();
  return inTransaction(ctx.client, async () => {
    // First-time provisioning of YOUR OWN dashboard sign-in only (your key proves who you are). Giving a colleague
    // credentials, or resetting anyone's existing credentials (including your own), needs a second operator:
    // request-credential-reset, approve-credential-reset (a different operator), claim-credentials (the target).
    if (input.handle !== actor.handle) {
      throw new OperatorError(
        'set-credentials is only for your own first sign-in. Credentials for another operator need two operators: ' +
          'account request-credential-reset, then a DIFFERENT operator runs account approve-credential-reset, ' +
          'then the target runs account claim-credentials.',
      );
    }
    const target = { id: actor.id };
    const existing = await ctx.client.query(
      'SELECT 1 FROM operator_credential WHERE operator_id = $1',
      [target.id],
    );
    const reset = existing.rowCount === 1;
    if (reset) {
      throw new OperatorError(
        'You already have dashboard credentials. Resetting them needs a second operator: ' +
          'account request-credential-reset, then a DIFFERENT operator runs account approve-credential-reset, ' +
          'then you run account claim-credentials.',
      );
    }
    try {
      await ctx.client.query(
        `INSERT INTO operator_credential (operator_id, email, password_hash, must_change_password, password_changed_at, created_at, updated_at)
         VALUES ($1, $2, $3, true, $4, $4, $4)
         ON CONFLICT (operator_id) DO UPDATE SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash,
           must_change_password = true, password_changed_at = EXCLUDED.password_changed_at, totp_secret_enc = NULL,
           totp_enrolled_at = NULL, totp_last_step = NULL, recovery_code_hashes = '{}', updated_at = EXCLUDED.updated_at`,
        [target.id, email, hash, now],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new OperatorError('Another operator already uses that email address.');
      }
      throw error;
    }
    await ctx.client.query(
      `UPDATE operator_session SET revoked_at = $2, revoked_reason = 'credentials_reset'
        WHERE operator_id = $1 AND revoked_at IS NULL`,
      [target.id, now],
    );
    await record(ctx, actor, {
      action: 'operator.credentials_set',
      reason,
      outcome: 'success',
      metadata: {
        targetOperatorId: target.id,
        handle: input.handle,
        email,
        firstTime: true,
      },
    });
    return { temporaryPassword, operatorId: target.id, reset: false };
  });
}

// ------------------------------------------------------------------------------------------
// retention of dead dashboard sessions (D-075, a narrow security-session exception under D-013)
// ------------------------------------------------------------------------------------------

export const MAX_PRUNE_DAYS = 3650;

/**
 * The retention period is ALWAYS supplied by the person running the command: there is no default, so no
 * retention period is ever assumed. A whole number of days from 1 to 3650.
 */
export function parsePruneDays(raw: string | undefined): number {
  if (raw === undefined || !/^[0-9]+$/.test(raw.trim())) {
    throw new OperatorError(
      'older-than-days is required: a whole number of days (no default is applied). Example: --older-than-days 90',
    );
  }
  const days = Number(raw.trim());
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_PRUNE_DAYS) {
    throw new OperatorError(`older-than-days must be a whole number from 1 to ${MAX_PRUNE_DAYS}.`);
  }
  return days;
}

export interface PruneSessionsResult {
  mode: 'dry-run' | 'applied';
  olderThanDays: number;
  cutoff: Date;
  /** dead sessions older than the retention period (what would be, or was, removed) */
  eligible: number;
  /** of those, how many had been revoked rather than expired */
  eligibleRevoked: number;
  deleted: number;
  /** sessions that are still usable now: never touched */
  liveSessions: number;
  totalSessions: number;
}

// When a session died: the earliest of its end, its idle end and its revocation.
const DEAD_AT = `LEAST(expires_at, idle_expires_at, COALESCE(revoked_at, 'infinity'::timestamptz))`;

/**
 * Removes operator dashboard sessions that have been dead (revoked or expired) for longer than
 * `olderThanDays`. A live session is never eligible. Without `apply` nothing is changed and only counts are
 * returned. Runs on the owner connection (the application role cannot delete sessions) and is recorded in
 * the signed operator audit with counts only: no session id, operator or address is ever returned or logged.
 */
export async function pruneOperatorSessions(
  ctx: OperatorContext,
  input: { olderThanDays: number; apply: boolean },
): Promise<PruneSessionsResult> {
  const actor = await authenticate(ctx);
  const olderThanDays = parsePruneDays(String(input.olderThanDays));
  const now = ctx.now();
  const cutoff = new Date(now.getTime() - olderThanDays * 86_400_000);
  return inTransaction(ctx.client, async () => {
    const counted = await ctx.client.query<{
      eligible: string;
      eligible_revoked: string;
      live: string;
      total: string;
    }>(
      `SELECT count(*) FILTER (WHERE ${DEAD_AT} < $1) AS eligible,
              count(*) FILTER (WHERE ${DEAD_AT} < $1 AND revoked_at IS NOT NULL) AS eligible_revoked,
              count(*) FILTER (WHERE ${DEAD_AT} > $2) AS live,
              count(*) AS total
         FROM operator_session`,
      [cutoff, now],
    );
    const c = counted.rows[0];
    let deleted = 0;
    if (input.apply) {
      // the same condition again, and "already dead" as a second guard: a live session cannot match
      const res = await ctx.client.query(
        `DELETE FROM operator_session WHERE ${DEAD_AT} < $1 AND ${DEAD_AT} <= $2`,
        [cutoff, now],
      );
      deleted = res.rowCount ?? 0;
    }
    const result: PruneSessionsResult = {
      mode: input.apply ? 'applied' : 'dry-run',
      olderThanDays,
      cutoff,
      eligible: Number(c?.eligible ?? 0),
      eligibleRevoked: Number(c?.eligible_revoked ?? 0),
      deleted,
      liveSessions: Number(c?.live ?? 0),
      totalSessions: Number(c?.total ?? 0),
    };
    await record(ctx, actor, {
      action: input.apply ? 'operator.sessions_pruned' : 'operator.sessions_prune_dry_run',
      reason: 'Operator session retention (D-075)',
      outcome: 'success',
      metadata: {
        olderThanDays,
        cutoff,
        eligible: result.eligible,
        eligibleRevoked: result.eligibleRevoked,
        deleted,
        liveSessions: result.liveSessions,
      },
    });
    return result;
  });
}

// ------------------------------------------------------------------------------------------
// two-person requests (shared plumbing)
// ------------------------------------------------------------------------------------------

interface RequestRow {
  id: string;
  kind: 'owner_recovery' | 'add_operator' | 'credential_reset';
  target_operator_id: string | null;
  requester_id: string;
  created_at: Date;
  expires_at: Date;
  reason: string;
  business_id: string | null;
  owner_user_id: string | null;
  owner_email: string | null;
  verification_channel: string | null;
  new_handle: string | null;
  new_display_name: string | null;
  new_public_key: string | null;
  new_fingerprint: string | null;
  requester_payload: string;
  requester_signature: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  decided_by: string | null;
}

const REQUEST_COLUMNS = `id, kind, requester_id, created_at, expires_at, reason, business_id, owner_user_id,
  owner_email, verification_channel, new_handle, new_display_name, new_public_key, new_fingerprint,
  target_operator_id, requester_payload, requester_signature, status, decided_by`;

async function lockRequest(ctx: OperatorContext, id: string): Promise<RequestRow> {
  const res = await ctx.client.query<RequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM operator_request WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const row = res.rows[0];
  if (row === undefined) throw new OperatorError('No such request.');
  return row;
}

/** What the requester signed, rebuilt from the stored columns (so tampering with either shows). */
function requestPayloadOf(row: RequestRow): Record<string, unknown> {
  if (row.kind === 'credential_reset') {
    return {
      v: 1,
      kind: row.kind,
      requestId: row.id,
      requesterId: row.requester_id,
      targetOperatorId: row.target_operator_id,
      channel: row.verification_channel,
      reason: row.reason,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }
  return row.kind === 'owner_recovery'
    ? {
        v: 1,
        kind: row.kind,
        requestId: row.id,
        requesterId: row.requester_id,
        businessId: row.business_id,
        ownerUserId: row.owner_user_id,
        ownerEmail: row.owner_email,
        channel: row.verification_channel,
        reason: row.reason,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      }
    : {
        v: 1,
        kind: row.kind,
        requestId: row.id,
        requesterId: row.requester_id,
        newHandle: row.new_handle,
        newDisplayName: row.new_display_name,
        newPublicKey: row.new_public_key,
        newFingerprint: row.new_fingerprint,
        reason: row.reason,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      };
}

async function requesterSignatureValid(ctx: OperatorContext, row: RequestRow): Promise<boolean> {
  const res = await ctx.client.query<{ public_key: string; status: string }>(
    'SELECT public_key, status FROM operator_account WHERE id = $1',
    [row.requester_id],
  );
  const requester = res.rows[0];
  if (requester === undefined || requester.status !== 'active') return false;
  return (
    row.requester_payload === canonicalJson(requestPayloadOf(row)) &&
    verifyText(requester.public_key, row.requester_payload, row.requester_signature)
  );
}

function decisionPayload(
  row: RequestRow,
  decision: 'approved' | 'rejected' | 'cancelled',
  decider: Actor,
  at: Date,
  extra: Record<string, unknown> = {},
): string {
  return canonicalJson({
    v: 1,
    decision,
    requestId: row.id,
    requestDigest: sha256Hex(row.requester_payload),
    deciderId: decider.id,
    decidedAt: at,
    ...extra,
  });
}

async function checkDecidable(
  ctx: OperatorContext,
  actor: Actor,
  row: RequestRow,
  kind: RequestRow['kind'],
  action: string,
): Promise<void> {
  const base: AuditEntry = {
    action,
    reason: `Request ${row.id}`,
    outcome: 'refused',
    requestId: row.id,
    // the audit constraint (rightly) forbids naming a person as their own co-operator
    ...(row.requester_id === actor.id ? {} : { coOperatorId: row.requester_id }),
    ...(row.business_id === null ? {} : { businessId: row.business_id }),
    ...(row.owner_user_id === null ? {} : { targetUserId: row.owner_user_id }),
    ...(row.verification_channel === null ? {} : { channel: row.verification_channel }),
  };
  // an unusable request is refused and recorded in its own committed transaction
  const reject = async (why: string, message: string): Promise<never> => {
    await ctx.client.query('ROLLBACK');
    return refuse(ctx, actor, { ...base, metadata: { why } }, message);
  };
  if (row.kind !== kind) return reject('wrong_kind', 'That request is not of this kind.');
  if (row.status !== 'pending')
    return reject('not_pending', `That request is already ${row.status}.`);
  if (row.expires_at <= ctx.now()) {
    return reject('expired', 'That request has expired. Start a new one.');
  }
  if (row.requester_id === actor.id) {
    return reject(
      'same_operator',
      'You made this request. A different operator must approve it; nobody can approve their own request.',
    );
  }
  if (!(await requesterSignatureValid(ctx, row))) {
    return reject(
      'requester_not_valid',
      'The requester is no longer an active operator, or the request does not match what they signed.',
    );
  }
}

// ------------------------------------------------------------------------------------------
// adding an operator (two operators must agree)
// ------------------------------------------------------------------------------------------

export async function requestAddOperator(
  ctx: OperatorContext,
  input: {
    handle: string;
    displayName: string;
    publicKey: string;
    fingerprint: string;
    reason: string;
  },
): Promise<{ requestId: string; expiresAt: Date }> {
  const actor = await authenticate(ctx);
  const reason = requireText('reason', input.reason, MAX_REASON);
  const op = validateNewOperator(input);
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + REQUEST_TTL_HOURS * 3_600_000);
  const requestId = randomUUID();
  const payload = canonicalJson({
    v: 1,
    kind: 'add_operator',
    requestId,
    requesterId: actor.id,
    newHandle: op.handle,
    newDisplayName: op.displayName,
    newPublicKey: op.publicKey,
    newFingerprint: op.fingerprint,
    reason,
    createdAt: now,
    expiresAt,
  });
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const signature = signText(ctx.key, payload);
  try {
    await inTransaction(ctx.client, async () => {
      await ctx.client.query(
        `INSERT INTO operator_request
           (id, kind, requester_id, created_at, expires_at, reason, new_handle, new_display_name,
            new_public_key, new_fingerprint, requester_payload, requester_signature)
         VALUES ($1, 'add_operator', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          requestId,
          actor.id,
          now,
          expiresAt,
          reason,
          op.handle,
          op.displayName,
          op.publicKey,
          op.fingerprint,
          payload,
          signature,
        ],
      );
      await record(ctx, actor, {
        action: 'operator.add_operator_requested',
        reason,
        outcome: 'pending',
        requestId,
        metadata: { handle: op.handle, fingerprint: op.fingerprint, expiresAt },
      });
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new OperatorError('A request to add that key is already pending.');
    }
    throw error;
  }
  return { requestId, expiresAt };
}

export async function approveAddOperator(
  ctx: OperatorContext,
  input: { requestId: string; fingerprint: string; note: string },
): Promise<OperatorRow> {
  const actor = await authenticate(ctx);
  const note = requireText('note', input.note, MAX_REASON);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const key = ctx.key;
  await ctx.client.query('BEGIN');
  const row = await lockRequest(ctx, input.requestId).catch(async (e: unknown) => {
    await ctx.client.query('ROLLBACK');
    throw e;
  });
  await checkDecidable(ctx, actor, row, 'add_operator', 'operator.add_operator_approval_refused');
  const typed = requireText('fingerprint', input.fingerprint, 64).toLowerCase();
  if (typed !== row.new_fingerprint) {
    await ctx.client.query('ROLLBACK');
    return refuse(
      ctx,
      actor,
      {
        action: 'operator.add_operator_approval_refused',
        reason: `Request ${row.id}`,
        outcome: 'refused',
        requestId: row.id,
        coOperatorId: row.requester_id,
        metadata: { why: 'fingerprint_mismatch' },
      },
      'The fingerprint you typed does not match the request. Ask the new operator to read theirs out.',
    );
  }
  try {
    const now = ctx.now();
    const created = await ctx.client.query<{ id: string }>(
      `INSERT INTO operator_account (handle, display_name, public_key, fingerprint, created_at, added_via, add_request_id)
       VALUES ($1, $2, $3, $4, $5, 'approved_request', $6) RETURNING id`,
      [row.new_handle, row.new_display_name, row.new_public_key, row.new_fingerprint, now, row.id],
    );
    const payload = decisionPayload(row, 'approved', actor, now);
    await ctx.client.query(
      `UPDATE operator_request SET status = 'approved', decided_by = $2, decided_at = $3,
              decision_note = $4, decision_payload = $5, decision_signature = $6 WHERE id = $1`,
      [row.id, actor.id, now, note, payload, signText(key, payload)],
    );
    await record(ctx, actor, {
      action: 'operator.add_operator_approved',
      reason: note,
      outcome: 'success',
      requestId: row.id,
      coOperatorId: row.requester_id,
      metadata: {
        newOperatorId: created.rows[0]?.id,
        handle: row.new_handle,
        fingerprint: row.new_fingerprint,
      },
    });
    await ctx.client.query('COMMIT');
  } catch (error) {
    await ctx.client.query('ROLLBACK');
    throw error;
  }
  const all = await listOperators(ctx);
  const added = all.find((o) => o.handle === row.new_handle);
  if (added === undefined) throw new OperatorError('Approval failed.');
  return added;
}

// ------------------------------------------------------------------------------------------
// resetting an operator's dashboard credentials (two operators must agree; D-072)
// ------------------------------------------------------------------------------------------

/** How long the target has to claim an approved reset. */
export const CREDENTIAL_CLAIM_HOURS = 24;

/**
 * Step 1: any active operator asks for the dashboard credentials of an operator (possibly themselves) to be
 * reset or first created. Nothing changes yet. `channel` says how the target's identity was confirmed.
 */
export async function requestCredentialReset(
  ctx: OperatorContext,
  input: { handle: string; channel: string; reason: string },
): Promise<{
  requestId: string;
  expiresAt: Date;
  targetHandle: string;
  otherActiveOperators: number;
}> {
  const actor = await authenticate(ctx);
  const reason = requireText('reason', input.reason, MAX_REASON);
  const channel = requireText('channel', input.channel, MAX_TEXT);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const target = (
    await ctx.client.query<{ id: string }>(
      `SELECT id FROM operator_account WHERE handle = $1 AND status = 'active'`,
      [input.handle],
    )
  ).rows[0];
  if (target === undefined) throw new OperatorError('No active operator has that handle.');
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + REQUEST_TTL_HOURS * 3_600_000);
  const requestId = randomUUID();
  const payload = canonicalJson({
    v: 1,
    kind: 'credential_reset',
    requestId,
    requesterId: actor.id,
    targetOperatorId: target.id,
    channel,
    reason,
    createdAt: now,
    expiresAt,
  });
  const signature = signText(ctx.key, payload);
  try {
    await inTransaction(ctx.client, async () => {
      await ctx.client.query(
        `INSERT INTO operator_request
           (id, kind, requester_id, created_at, expires_at, reason, verification_channel, target_operator_id,
            requester_payload, requester_signature)
         VALUES ($1, 'credential_reset', $2, $3, $4, $5, $6, $7, $8, $9)`,
        [requestId, actor.id, now, expiresAt, reason, channel, target.id, payload, signature],
      );
      await record(ctx, actor, {
        action: 'operator.credential_reset_requested',
        reason,
        outcome: 'pending',
        requestId,
        channel,
        metadata: { targetOperatorId: target.id, handle: input.handle, expiresAt },
      });
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new OperatorError('A credential reset for that operator is already pending.');
    }
    throw error;
  }
  const others = await ctx.client.query<{ n: string }>(
    `SELECT count(*) AS n FROM operator_account WHERE status = 'active' AND id <> $1`,
    [actor.id],
  );
  return {
    requestId,
    expiresAt,
    targetHandle: input.handle,
    otherActiveOperators: Number(others.rows[0]?.n ?? 0),
  };
}

/**
 * Step 2: a DIFFERENT active operator approves. No password exists yet and nobody is shown one: approval only
 * opens a one-time claim that the target operator alone can use with their own key.
 */
export async function approveCredentialReset(
  ctx: OperatorContext,
  input: { requestId: string; note: string },
): Promise<{ targetHandle: string; claimUntil: Date; requestedBy: string }> {
  const actor = await authenticate(ctx);
  const note = requireText('note', input.note, MAX_REASON);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const key = ctx.key;
  await ctx.client.query('BEGIN');
  const row = await lockRequest(ctx, input.requestId).catch(async (e: unknown) => {
    await ctx.client.query('ROLLBACK');
    throw e;
  });
  await checkDecidable(
    ctx,
    actor,
    row,
    'credential_reset',
    'operator.credential_reset_approval_refused',
  );
  try {
    const target = (
      await ctx.client.query<{ handle: string; status: string }>(
        'SELECT handle, status FROM operator_account WHERE id = $1',
        [row.target_operator_id],
      )
    ).rows[0];
    if (target === undefined || target.status !== 'active') {
      throw new OperatorError('The target is no longer an active operator.');
    }
    const requester = (
      await ctx.client.query<{ handle: string }>(
        'SELECT handle FROM operator_account WHERE id = $1',
        [row.requester_id],
      )
    ).rows[0];
    const now = ctx.now();
    const claimUntil = new Date(now.getTime() + CREDENTIAL_CLAIM_HOURS * 3_600_000);
    const payload = decisionPayload(row, 'approved', actor, now);
    await ctx.client.query(
      `UPDATE operator_request SET status = 'approved', decided_by = $2, decided_at = $3,
              decision_note = $4, decision_payload = $5, decision_signature = $6 WHERE id = $1`,
      [row.id, actor.id, now, note, payload, signText(key, payload)],
    );
    await ctx.client.query(
      `INSERT INTO operator_credential_reset (request_id, target_operator_id, approved_at, expires_at)
       VALUES ($1, $2, $3, $4)`,
      [row.id, row.target_operator_id, now, claimUntil],
    );
    await record(ctx, actor, {
      action: 'operator.credential_reset_approved',
      reason: note,
      outcome: 'success',
      requestId: row.id,
      coOperatorId: row.requester_id,
      ...(row.verification_channel === null ? {} : { channel: row.verification_channel }),
      metadata: { targetOperatorId: row.target_operator_id, handle: target.handle, claimUntil },
    });
    await ctx.client.query('COMMIT');
    return { targetHandle: target.handle, claimUntil, requestedBy: requester?.handle ?? '' };
  } catch (error) {
    await ctx.client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Step 3: the TARGET operator, with their own key, claims the approved reset once. The password and the
 * authenticator are replaced, every dashboard session is ended, and a temporary password is returned (printed
 * once on the target's own terminal). A claim cannot be repeated, used by anyone else, or used after it expires.
 */
export async function claimCredentialReset(
  ctx: OperatorContext,
  input: { requestId: string; email?: string },
): Promise<{ temporaryPassword: string; requestedBy: string; approvedBy: string }> {
  const actor = await authenticate(ctx);
  if (ctx.hashPassword === undefined) throw new OperatorError('Password hashing is not available.');
  const temporaryPassword = newOperatorTemporaryPassword();
  const hash = await ctx.hashPassword(temporaryPassword);
  const supplied = input.email === undefined ? undefined : normalizeEmail(input.email);
  if (supplied !== undefined && !isEmail(supplied))
    throw new OperatorError('email is not a valid email address.');
  await ctx.client.query('BEGIN');
  try {
    const found = await ctx.client.query<{
      target_operator_id: string;
      expires_at: Date;
      claimed_at: Date | null;
    }>(
      'SELECT target_operator_id, expires_at, claimed_at FROM operator_credential_reset WHERE request_id = $1 FOR UPDATE',
      [input.requestId],
    );
    const reset = found.rows[0];
    const row = await lockRequest(ctx, input.requestId).catch(() => undefined);
    const now = ctx.now();
    const why =
      reset === undefined || row === undefined
        ? 'not_approved'
        : reset.target_operator_id !== actor.id
          ? 'not_target'
          : reset.claimed_at !== null
            ? 'already_claimed'
            : reset.expires_at <= now
              ? 'claim_expired'
              : row.status !== 'approved' || row.kind !== 'credential_reset'
                ? 'not_approved'
                : undefined;
    if (why !== undefined) {
      await ctx.client.query('ROLLBACK');
      return await refuse(
        ctx,
        actor,
        {
          action: 'operator.credentials_claim_refused',
          reason: `Request ${input.requestId}`,
          outcome: 'refused',
          ...(row === undefined ? {} : { requestId: row.id }),
          metadata: { why },
        },
        why === 'not_target'
          ? 'That reset belongs to a different operator. Only the target can claim it.'
          : why === 'already_claimed'
            ? 'That reset was already claimed. Start a new request.'
            : why === 'claim_expired'
              ? 'The claim window has passed. Start a new request.'
              : 'There is no approved credential reset with that id.',
      );
    }
    if (reset === undefined || row === undefined) throw new OperatorError('Claim failed.');
    // the request and its approval must still verify against the operators' registered keys
    const keys = await ctx.client.query<{ id: string; public_key: string; handle: string }>(
      'SELECT id, public_key, handle FROM operator_account WHERE id = ANY($1::uuid[])',
      [[row.requester_id, row.decided_by ?? row.requester_id]],
    );
    const keyOf = (id: string | null) => keys.rows.find((k) => k.id === id);
    const requester = keyOf(row.requester_id);
    const decider = keyOf(row.decided_by);
    const decision = (
      await ctx.client.query<{ decision_payload: string; decision_signature: string }>(
        'SELECT decision_payload, decision_signature FROM operator_request WHERE id = $1',
        [row.id],
      )
    ).rows[0];
    if (
      requester === undefined ||
      decider === undefined ||
      decision === undefined ||
      row.requester_payload !== canonicalJson(requestPayloadOf(row)) ||
      !verifyText(requester.public_key, row.requester_payload, row.requester_signature) ||
      !verifyText(decider.public_key, decision.decision_payload, decision.decision_signature) ||
      !decision.decision_payload.includes(sha256Hex(row.requester_payload))
    ) {
      throw new OperatorError('The approval does not verify; the reset was not applied.');
    }
    // single use, atomically: a second claim updates no row
    const claimed = await ctx.client.query(
      `UPDATE operator_credential_reset SET claimed_at = $2
        WHERE request_id = $1 AND claimed_at IS NULL AND expires_at > $2 RETURNING request_id`,
      [row.id, now],
    );
    if (claimed.rowCount !== 1) throw new OperatorError('That reset was already claimed.');
    const existing = await ctx.client.query<{ email: string }>(
      'SELECT email FROM operator_credential WHERE operator_id = $1',
      [actor.id],
    );
    const email = supplied ?? existing.rows[0]?.email;
    if (email === undefined) {
      throw new OperatorError(
        'This is your first dashboard sign-in: pass --email with the address you will sign in with.',
      );
    }
    try {
      await ctx.client.query(
        `INSERT INTO operator_credential (operator_id, email, password_hash, must_change_password, password_changed_at, created_at, updated_at)
         VALUES ($1, $2, $3, true, $4, $4, $4)
         ON CONFLICT (operator_id) DO UPDATE SET email = EXCLUDED.email, password_hash = EXCLUDED.password_hash,
           must_change_password = true, password_changed_at = EXCLUDED.password_changed_at, totp_secret_enc = NULL,
           totp_enrolled_at = NULL, totp_last_step = NULL, recovery_code_hashes = '{}', updated_at = EXCLUDED.updated_at`,
        [actor.id, email, hash, now],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new OperatorError('Another operator already uses that email address.');
      }
      throw error;
    }
    await ctx.client.query(
      `UPDATE operator_session SET revoked_at = $2, revoked_reason = 'credentials_reset'
        WHERE operator_id = $1 AND revoked_at IS NULL`,
      [actor.id, now],
    );
    await record(ctx, actor, {
      action: 'operator.credentials_reset_claimed',
      reason: `Credential reset ${row.id} claimed by the operator it was approved for`,
      outcome: 'success',
      requestId: row.id,
      ...(decider.id === actor.id ? {} : { coOperatorId: decider.id }),
      ...(row.verification_channel === null ? {} : { channel: row.verification_channel }),
      metadata: {
        targetOperatorId: actor.id,
        requestedBy: requester.id,
        approvedBy: decider.id,
        mfaCleared: true,
        sessionsEnded: true,
      },
    });
    await ctx.client.query('COMMIT');
    return { temporaryPassword, requestedBy: requester.handle, approvedBy: decider.handle };
  } catch (error) {
    await ctx.client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

// ------------------------------------------------------------------------------------------
// registration codes
// ------------------------------------------------------------------------------------------

export interface CreatedRegistrationInvite {
  id: string;
  /** shown once; only its hash is stored */
  code: string;
  expiresAt: Date;
  boundEmail: string;
}

/** The email is MANDATORY: a code works only for the address it was issued to. */
export async function createRegistrationInvite(
  ctx: OperatorContext,
  input: { note: string; reason: string; email: string; days: number },
): Promise<CreatedRegistrationInvite> {
  const actor = await authenticate(ctx);
  const note = requireText('note', input.note, MAX_TEXT);
  const reason = requireText('reason', input.reason, MAX_REASON);
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 90) {
    throw new OperatorError('days must be a whole number from 1 to 90.');
  }
  const boundEmail = normalizeEmail(requireText('email', input.email, 254));
  if (!isEmail(boundEmail)) throw new OperatorError('email is not a valid email address.');
  const { code, hash } = generateRegistrationCode();
  const created = ctx.now();
  const expiresAt = new Date(created.getTime() + input.days * 86_400_000);

  const id = await inTransaction(ctx.client, async () => {
    const res = await ctx.client.query<{ id: string }>(
      `INSERT INTO registration_invite
         (token_hash, note, bound_email, created_by_operator, created_by_operator_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [hash, note, boundEmail, actor.handle, actor.id, created, expiresAt],
    );
    const inviteId = res.rows[0]?.id ?? '';
    await record(ctx, actor, {
      action: 'operator.registration_invite_created',
      reason,
      outcome: 'success',
      metadata: { registrationInviteId: inviteId, note, boundEmail, expiresAt },
    });
    return inviteId;
  });
  return { id, code, expiresAt, boundEmail };
}

export async function revokeRegistrationInvite(
  ctx: OperatorContext,
  input: { id: string; reason: string },
): Promise<void> {
  const actor = await authenticate(ctx);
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
    await record(ctx, actor, {
      action: 'operator.registration_invite_revoked',
      reason,
      outcome: 'success',
      metadata: { registrationInviteId: input.id },
    });
  });
}

export interface RegistrationInviteRow {
  id: string;
  note: string;
  boundEmail: string | null;
  createdByOperator: string;
  createdAt: Date;
  expiresAt: Date;
  status: 'open' | 'used' | 'revoked' | 'expired';
}

/** Never returns a hash or a code (neither can be recovered from the database). */
export async function listRegistrationInvites(
  ctx: OperatorContext,
): Promise<RegistrationInviteRow[]> {
  await authenticate(ctx);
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
    boundEmail: r.bound_email,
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
// Owner recovery (two operators)
// ------------------------------------------------------------------------------------------

type OwnerState =
  | { ok: true; businessName: string; ownerName: string }
  | { ok: false; why: 'not_an_owner' | 'owner_deactivated' };

/** Must run inside a transaction: sets the tenant scope the way Database.withBusiness does. */
async function inspectOwner(
  ctx: OperatorContext,
  businessId: string,
  userId: string,
): Promise<OwnerState> {
  await ctx.client.query(`SELECT set_config('app.business_id', $1, true)`, [businessId]);
  const user = await ctx.client.query<{
    role: string;
    status: string;
    display_name: string;
    business_name: string;
  }>(
    `SELECT u.role, u.status, u.display_name, b.name AS business_name
       FROM app_user u JOIN business b ON b.id = u.business_id
      WHERE u.id = $1`,
    [userId],
  );
  const row = user.rows[0];
  if (row?.role !== 'owner') return { ok: false, why: 'not_an_owner' };
  if (row.status !== 'active') return { ok: false, why: 'owner_deactivated' };
  return { ok: true, businessName: row.business_name, ownerName: row.display_name };
}

const OWNER_REFUSAL: Record<'no_such_account' | 'not_an_owner' | 'owner_deactivated', string> = {
  no_such_account: 'No account uses that email address.',
  not_an_owner: 'That account is not a business Owner. Staff are reset by their Owner or Manager.',
  owner_deactivated: 'That Owner account is deactivated.',
};

export interface OwnerRecoveryRequested {
  requestId: string;
  expiresAt: Date;
  businessId: string;
  businessName: string;
  ownerName: string;
  /** active operators other than you who could approve; 0 means the request will wait */
  otherActiveOperators: number;
}

/**
 * Step 1 of 2. Records WHO is asking, for which Owner, and over which channel the Owner's identity
 * was verified. Issues nothing: no code exists until a different operator approves.
 */
export async function requestOwnerRecovery(
  ctx: OperatorContext,
  input: { email: string; reason: string; channel: string },
): Promise<OwnerRecoveryRequested> {
  const actor = await authenticate(ctx);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const key = ctx.key;
  const reason = requireText('reason', input.reason, MAX_REASON);
  const channel = requireText('channel', input.channel, MAX_TEXT);
  const email = normalizeEmail(requireText('email', input.email, 254));

  const found = await ctx.client.query<{ business_id: string; user_id: string }>(
    'SELECT business_id, user_id FROM auth_resolve_login($1)',
    [email],
  );
  const hit = found.rows[0];
  const base = { action: 'operator.owner_recovery_requested', reason, channel } as const;
  if (hit === undefined) {
    return refuse(
      ctx,
      actor,
      { ...base, outcome: 'refused', metadata: { why: 'no_such_account' } },
      OWNER_REFUSAL.no_such_account,
    );
  }
  const target = { businessId: hit.business_id, userId: hit.user_id };
  const now = ctx.now();
  const expiresAt = new Date(now.getTime() + REQUEST_TTL_HOURS * 3_600_000);
  const requestId = randomUUID();

  await ctx.client.query('BEGIN');
  let owner: OwnerState;
  try {
    owner = await inspectOwner(ctx, target.businessId, target.userId);
  } catch (error) {
    await ctx.client.query('ROLLBACK');
    throw error;
  }
  if (!owner.ok) {
    await ctx.client.query('ROLLBACK');
    return refuse(
      ctx,
      actor,
      {
        ...base,
        outcome: 'refused',
        businessId: target.businessId,
        targetUserId: target.userId,
        metadata: { why: owner.why },
      },
      OWNER_REFUSAL[owner.why],
    );
  }
  try {
    const payload = canonicalJson({
      v: 1,
      kind: 'owner_recovery',
      requestId,
      requesterId: actor.id,
      businessId: target.businessId,
      ownerUserId: target.userId,
      ownerEmail: email,
      channel,
      reason,
      createdAt: now,
      expiresAt,
    });
    await ctx.client.query(
      `INSERT INTO operator_request
         (id, kind, requester_id, created_at, expires_at, reason, business_id, owner_user_id, owner_email,
          verification_channel, requester_payload, requester_signature)
       VALUES ($1, 'owner_recovery', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        requestId,
        actor.id,
        now,
        expiresAt,
        reason,
        target.businessId,
        target.userId,
        email,
        channel,
        payload,
        signText(key, payload),
      ],
    );
    await record(ctx, actor, {
      ...base,
      outcome: 'pending',
      businessId: target.businessId,
      targetUserId: target.userId,
      requestId,
      metadata: { expiresAt },
    });
    await ctx.client.query('COMMIT');
  } catch (error) {
    await ctx.client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') {
      throw new OperatorError('A recovery request for that Owner is already pending.');
    }
    throw error;
  }
  const others = await ctx.client.query<{ n: string }>(
    `SELECT count(*) AS n FROM operator_account WHERE status = 'active' AND id <> $1`,
    [actor.id],
  );
  return {
    requestId,
    expiresAt,
    businessId: target.businessId,
    businessName: owner.businessName,
    ownerName: owner.ownerName,
    otherActiveOperators: Number(others.rows[0]?.n ?? '0'),
  };
}

export interface OwnerResetIssued {
  /** shown once; the Owner enters it at POST /auth/reset-password together with a new password */
  code: string;
  expiresAt: Date;
  businessId: string;
  businessName: string;
  ownerUserId: string;
  ownerName: string;
  requestedBy: string;
  approvedBy: string;
  verificationChannel: string;
}

/**
 * Step 2 of 2, by a DIFFERENT authenticated operator. Re-checks everything (the requester is still
 * an active operator and signed exactly this request, the Owner is still an active Owner), then
 * issues the one-time code. The approver never sees or sets the password: the Owner chooses it.
 */
export async function approveOwnerRecovery(
  ctx: OperatorContext,
  input: { requestId: string; note: string; ttlHours: number },
): Promise<OwnerResetIssued> {
  const actor = await authenticate(ctx);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const key = ctx.key;
  const note = requireText('note', input.note, MAX_REASON);
  if (!Number.isInteger(input.ttlHours) || input.ttlHours < 1 || input.ttlHours > 168) {
    throw new OperatorError('ttlHours must be a whole number from 1 to 168.');
  }
  await ctx.client.query('BEGIN');
  const row = await lockRequest(ctx, input.requestId).catch(async (e: unknown) => {
    await ctx.client.query('ROLLBACK');
    throw e;
  });
  await checkDecidable(
    ctx,
    actor,
    row,
    'owner_recovery',
    'operator.owner_recovery_approval_refused',
  );
  const businessId = row.business_id ?? '';
  const userId = row.owner_user_id ?? '';
  const channel = row.verification_channel ?? '';

  try {
    const owner = await inspectOwner(ctx, businessId, userId);
    if (!owner.ok) {
      await ctx.client.query('ROLLBACK');
      return await refuse(
        ctx,
        actor,
        {
          action: 'operator.owner_recovery_approval_refused',
          reason: `Request ${row.id}`,
          outcome: 'refused',
          requestId: row.id,
          coOperatorId: row.requester_id,
          businessId,
          targetUserId: userId,
          channel,
          metadata: { why: owner.why },
        },
        OWNER_REFUSAL[owner.why],
      );
    }
    const requester = await ctx.client.query<{ handle: string }>(
      'SELECT handle FROM operator_account WHERE id = $1',
      [row.requester_id],
    );
    const now = ctx.now();
    const expiresAt = new Date(now.getTime() + input.ttlHours * 3_600_000);
    const { code, hash } = generateCode('rst', businessId);
    const resetId = randomUUID();

    // any earlier unused code for this Owner is spent: one live recovery code at a time
    const spent = await ctx.client.query(
      `UPDATE password_reset SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL`,
      [userId, now],
    );
    // the request is approved FIRST: the database refuses the reset row without an approved request
    const payload = decisionPayload(row, 'approved', actor, now, { resetId });
    await ctx.client.query(
      `UPDATE operator_request SET status = 'approved', decided_by = $2, decided_at = $3,
              decision_note = $4, decision_payload = $5, decision_signature = $6, reset_id = $7
        WHERE id = $1`,
      [row.id, actor.id, now, note, payload, signText(key, payload), resetId],
    );
    await ctx.client.query(
      `INSERT INTO password_reset
         (id, business_id, user_id, token_hash, created_by, issued_by_operator, operator_request_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, NULL, true, $5, $6, $7)`,
      [resetId, businessId, userId, hash, row.id, now, expiresAt],
    );
    const requestedBy = requester.rows[0]?.handle ?? '';
    // visible inside the business's own audit trail as well as the operators'
    await ctx.client.query(
      `INSERT INTO audit_log (business_id, actor_user_id, action, outcome, target_user_id, metadata, created_at)
       VALUES ($1, NULL, 'operator.owner_reset_code_issued', 'success', $2, $3, $4)`,
      [
        businessId,
        userId,
        JSON.stringify({
          passwordResetId: resetId,
          requestId: row.id,
          requestedBy,
          approvedBy: actor.handle,
          verificationChannel: channel,
          expiresAt,
        }),
        now,
      ],
    );
    await record(ctx, actor, {
      action: 'operator.owner_reset_code_issued',
      reason: note,
      outcome: 'code_issued',
      requestId: row.id,
      coOperatorId: row.requester_id,
      businessId,
      targetUserId: userId,
      channel,
      metadata: {
        passwordResetId: resetId,
        requestedBy,
        approvedBy: actor.handle,
        expiresAt,
        spentEarlierCodes: spent.rowCount ?? 0,
      },
    });
    await ctx.client.query('COMMIT');
    return {
      code,
      expiresAt,
      businessId,
      businessName: owner.businessName,
      ownerUserId: userId,
      ownerName: owner.ownerName,
      requestedBy,
      approvedBy: actor.handle,
      verificationChannel: channel,
    };
  } catch (error) {
    await ctx.client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Reject (by a different operator) or cancel (by the requester) a pending request of either kind. */
export async function decideRequest(
  ctx: OperatorContext,
  input: { requestId: string; decision: 'rejected' | 'cancelled'; note: string },
): Promise<void> {
  const actor = await authenticate(ctx);
  if (ctx.key === undefined) throw new OperatorError('This command needs an operator key.');
  const key = ctx.key;
  const note = requireText('note', input.note, MAX_REASON);
  await ctx.client.query('BEGIN');
  const row = await lockRequest(ctx, input.requestId).catch(async (e: unknown) => {
    await ctx.client.query('ROLLBACK');
    throw e;
  });
  try {
    if (row.status !== 'pending') throw new OperatorError(`That request is already ${row.status}.`);
    if (input.decision === 'rejected' && row.requester_id === actor.id) {
      throw new OperatorError('You made this request: cancel it instead of rejecting it.');
    }
    if (input.decision === 'cancelled' && row.requester_id !== actor.id) {
      throw new OperatorError(
        'Only the operator who made a request can cancel it; reject it instead.',
      );
    }
    const now = ctx.now();
    const payload = decisionPayload(row, input.decision, actor, now);
    await ctx.client.query(
      `UPDATE operator_request SET status = $2, decided_by = $3, decided_at = $4,
              decision_note = $5, decision_payload = $6, decision_signature = $7 WHERE id = $1`,
      [row.id, input.decision, actor.id, now, note, payload, signText(key, payload)],
    );
    await record(ctx, actor, {
      action: `operator.${row.kind}_${input.decision}`,
      reason: note,
      outcome: input.decision,
      requestId: row.id,
      ...(input.decision === 'rejected' ? { coOperatorId: row.requester_id } : {}),
      ...(row.business_id === null ? {} : { businessId: row.business_id }),
      ...(row.owner_user_id === null ? {} : { targetUserId: row.owner_user_id }),
      ...(row.verification_channel === null ? {} : { channel: row.verification_channel }),
    });
    await ctx.client.query('COMMIT');
  } catch (error) {
    await ctx.client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export interface RequestSummary {
  id: string;
  kind: 'owner_recovery' | 'add_operator' | 'credential_reset';
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';
  requestedBy: string;
  decidedBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  /** owner email, or the new operator's handle */
  subject: string;
  channel: string | null;
}

export async function listRequests(ctx: OperatorContext): Promise<RequestSummary[]> {
  await authenticate(ctx);
  const res = await ctx.client.query<{
    id: string;
    kind: 'owner_recovery' | 'add_operator' | 'credential_reset';
    status: 'pending' | 'approved' | 'rejected' | 'cancelled';
    requested_by: string;
    decided_by: string | null;
    created_at: Date;
    expires_at: Date;
    subject: string;
    verification_channel: string | null;
  }>(
    `SELECT r.id, r.kind, r.status, a.handle AS requested_by, d.handle AS decided_by,
            r.created_at, r.expires_at, coalesce(r.owner_email, r.new_handle, t.handle) AS subject, r.verification_channel
       FROM operator_request r
       JOIN operator_account a ON a.id = r.requester_id
       LEFT JOIN operator_account d ON d.id = r.decided_by
       LEFT JOIN operator_account t ON t.id = r.target_operator_id
      ORDER BY r.created_at DESC LIMIT 100`,
  );
  const now = ctx.now();
  return res.rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status === 'pending' && r.expires_at <= now ? 'expired' : r.status,
    requestedBy: r.requested_by,
    decidedBy: r.decided_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    subject: r.subject,
    channel: r.verification_channel,
  }));
}

// ------------------------------------------------------------------------------------------
// verifying the record
// ------------------------------------------------------------------------------------------

function nonceOf(signedPayload: string): string {
  try {
    const parsed = JSON.parse(signedPayload) as { nonce?: unknown };
    return typeof parsed.nonce === 'string' ? parsed.nonce : '';
  } catch {
    return '';
  }
}

export interface AuditVerification {
  checkedAudit: number;
  checkedRequests: number;
  problems: string[];
}

/**
 * Re-verifies every signed audit row and every request against the operators' registered public
 * keys, and checks that the columns still say what the signed text says. Needs no key and no
 * secret, so anyone with read access (for example the business owner's representative) can run it.
 */
export async function verifyOperatorAudit(client: ClientBase): Promise<AuditVerification> {
  const problems: string[] = [];
  const keys = new Map<string, string>();
  for (const r of (
    await client.query<{ id: string; public_key: string }>(
      'SELECT id, public_key FROM operator_account',
    )
  ).rows) {
    keys.set(r.id, r.public_key);
  }
  const audit = await client.query<{
    id: string;
    created_at: Date;
    action: string;
    reason: string;
    outcome: string | null;
    operator_id: string | null;
    co_operator_id: string | null;
    business_id: string | null;
    target_user_id: string | null;
    verification_channel: string | null;
    request_id: string | null;
    metadata: Record<string, unknown>;
    signed_payload: string | null;
    signature: string | null;
  }>(
    `SELECT id, created_at, action, reason, outcome, operator_id, co_operator_id, business_id, target_user_id,
            verification_channel, request_id, metadata, signed_payload, signature
       FROM operator_audit WHERE signature IS NOT NULL ORDER BY created_at, id`,
  );
  for (const r of audit.rows) {
    const publicKey = r.operator_id === null ? undefined : keys.get(r.operator_id);
    if (publicKey === undefined || r.signed_payload === null || r.signature === null) {
      problems.push(`audit ${r.id}: signer unknown`);
      continue;
    }
    if (!verifyText(publicKey, r.signed_payload, r.signature)) {
      problems.push(`audit ${r.id}: signature does not verify`);
      continue;
    }
    const expected = canonicalJson(
      auditPayload(
        { id: r.operator_id ?? '', handle: '', displayName: '' },
        {
          action: r.action,
          reason: r.reason,
          outcome: r.outcome ?? '',
          ...(r.co_operator_id === null ? {} : { coOperatorId: r.co_operator_id }),
          ...(r.business_id === null ? {} : { businessId: r.business_id }),
          ...(r.target_user_id === null ? {} : { targetUserId: r.target_user_id }),
          ...(r.verification_channel === null ? {} : { channel: r.verification_channel }),
          ...(r.request_id === null ? {} : { requestId: r.request_id }),
          metadata: r.metadata,
        },
        r.created_at,
        nonceOf(r.signed_payload),
      ),
    );
    if (expected !== r.signed_payload) {
      problems.push(`audit ${r.id}: columns differ from what was signed`);
    }
  }
  const requests = await client.query<
    RequestRow & { decision_payload: string | null; decision_signature: string | null }
  >(
    `SELECT ${REQUEST_COLUMNS}, decision_payload, decision_signature FROM operator_request ORDER BY created_at`,
  );
  for (const r of requests.rows) {
    const requesterKey = keys.get(r.requester_id);
    if (
      requesterKey === undefined ||
      r.requester_payload !== canonicalJson(requestPayloadOf(r)) ||
      !verifyText(requesterKey, r.requester_payload, r.requester_signature)
    ) {
      problems.push(`request ${r.id}: requester signature does not verify`);
    }
    if (r.decided_by !== null) {
      const deciderKey = keys.get(r.decided_by);
      if (
        deciderKey === undefined ||
        r.decision_payload === null ||
        r.decision_signature === null ||
        !verifyText(deciderKey, r.decision_payload, r.decision_signature) ||
        !r.decision_payload.includes(sha256Hex(r.requester_payload))
      ) {
        problems.push(`request ${r.id}: decision signature does not verify`);
      }
    }
  }
  return { checkedAudit: audit.rows.length, checkedRequests: requests.rows.length, problems };
}
