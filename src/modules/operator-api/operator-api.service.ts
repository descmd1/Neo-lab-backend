import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { auditPayload } from '../../operator/commands.js';
import { canonicalJson, verifyText } from '../../operator/keys.js';
import { CLOCK, type Clock } from '../../platform/clock.js';
import { Database, type Tx } from '../../platform/database/database.js';
import { ApiException, isPgError } from '../../platform/http/errors.js';
import type { Plain } from '../auth/dto/session.dto.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import {
  DEFAULT_INVITE_DAYS,
  RegistrationInviteService,
  type InviteRecord,
} from '../tenancy/registration-invite.service.js';
import type {
  CreatedRegistrationInviteDto,
  OperatorIdentityDto,
  RegistrationInviteDto,
  RegistrationInvitePageDto,
} from './dto/operator-invites.dto.js';
import {
  DEFAULT_CREATE_REASON,
  DEFAULT_INVITE_NOTE,
  DEFAULT_REVOKE_REASON,
  OPERATOR_ACTIONS,
  READ_REASON,
  SIGNATURE_WINDOW_MS,
  parseSignedHeaders,
  type SignedHeaders,
} from './operator-signing.js';

const DAY_MS = 86_400_000;

export interface RawRequest {
  method: string;
  /** the request target exactly as received: path plus query string */
  target: string;
  headers: Record<string, string | string[] | undefined>;
  ip: string;
}

interface Operation {
  action: string;
  reason: string;
  /** the fields of the operation (without `http`, which the service adds from the request itself) */
  fields: Record<string, unknown>;
}

interface Operator {
  id: string;
  handle: string;
}

function iso(d: Date | null): string | null {
  return d === null ? null : d.toISOString();
}

function toDto(r: InviteRecord): Plain<RegistrationInviteDto> {
  return {
    id: r.id,
    email: r.email,
    status: r.status,
    note: r.note,
    issuedBy: r.issuedBy,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    usedAt: iso(r.usedAt),
    revokedAt: iso(r.revokedAt),
  };
}

/**
 * Platform Operator registration invitations over HTTP.
 *
 * Authentication is a signature, not a password or a token: the operator's private Ed25519 key never
 * leaves their machine, and the request carries a signature made with it (contract in
 * operator-signing.ts). For every privileged call, in ONE database transaction:
 *   1. the operator is looked up by key fingerprint and must be ACTIVE;
 *   2. the signature is verified against the REGISTERED public key over text the server rebuilds
 *      from this very request (method, path, operation fields, nonce, time);
 *   3. the signed audit row is inserted. A signature can be stored only once, so a replay of a
 *      captured request fails here, and the database policy refuses an unsigned row;
 *   4. the operation runs.
 * If any step fails, nothing is kept: no invitation without its signed audit row, and no audit row
 * for an invitation that was refused.
 */
@Injectable()
export class OperatorApiService {
  private readonly logger = new Logger(OperatorApiService.name);

  constructor(
    private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly rate: RateLimitService,
    private readonly invites: RegistrationInviteService,
  ) {}

  /** Public data about a key (an operator's public key fingerprint is not a secret). */
  async identity(fingerprint: string, ip: string): Promise<OperatorIdentityDto> {
    this.rate.hitIp('operator-identity', ip);
    const row = await this.db.withBusiness(randomUUID(), (trx) =>
      trx
        .selectFrom('operator_account')
        .select(['id', 'handle', 'display_name'])
        .where('fingerprint', '=', fingerprint)
        .where('status', '=', 'active')
        .executeTakeFirst(),
    );
    if (row === undefined) throw new ApiException('not_found');
    return { operatorId: row.id, handle: row.handle, displayName: row.display_name };
  }

  async create(
    req: RawRequest,
    body: { id: string; email: string; validityDays?: number; reason?: string; note?: string },
  ): Promise<CreatedRegistrationInviteDto> {
    const days = body.validityDays ?? DEFAULT_INVITE_DAYS;
    const note = body.note?.trim() || DEFAULT_INVITE_NOTE;
    const reason = body.reason?.trim() || DEFAULT_CREATE_REASON;
    return this.signed(
      req,
      (at) => ({
        action: OPERATOR_ACTIONS.created,
        reason,
        fields: {
          registrationInviteId: body.id,
          boundEmail: body.email,
          note,
          validityDays: days,
          expiresAt: new Date(at.getTime() + days * DAY_MS).toISOString(),
        },
      }),
      async (trx, operator, at) => {
        const issued = await this.invites.issue(trx, {
          id: body.id,
          email: body.email,
          days,
          note,
          operatorId: operator.id,
          operatorHandle: operator.handle,
          at,
        });
        const record = await this.invites.find(trx, body.id, at);
        return { ...toDto(record), code: issued.code };
      },
    );
  }

  async revoke(
    req: RawRequest,
    id: string,
    body: { reason?: string },
  ): Promise<RegistrationInviteDto> {
    const reason = body.reason?.trim() || DEFAULT_REVOKE_REASON;
    return this.signed(
      req,
      () => ({
        action: OPERATOR_ACTIONS.revoked,
        reason,
        fields: { registrationInviteId: id },
      }),
      async (trx, _operator, at) => {
        await this.invites.revoke(trx, id, at);
        return toDto(await this.invites.find(trx, id, at));
      },
    );
  }

  async list(req: RawRequest, page: number, pageSize: number): Promise<RegistrationInvitePageDto> {
    return this.signed(
      req,
      () => ({ action: OPERATOR_ACTIONS.listed, reason: READ_REASON, fields: {} }),
      async (trx, _operator, at) => {
        const { items, total } = await this.invites.list(trx, page, pageSize, at);
        return { items: items.map(toDto), page, pageSize, total };
      },
    );
  }

  async detail(req: RawRequest, id: string): Promise<RegistrationInviteDto> {
    return this.signed(
      req,
      () => ({
        action: OPERATOR_ACTIONS.viewed,
        reason: READ_REASON,
        fields: { registrationInviteId: id },
      }),
      async (trx, _operator, at) => toDto(await this.invites.find(trx, id, at)),
    );
  }

  private async signed<T>(
    req: RawRequest,
    operation: (at: Date) => Operation,
    work: (trx: Tx, operator: Operator, at: Date) => Promise<T>,
  ): Promise<T> {
    const subject = this.subjectOf(req);
    this.rate.hitIp('operator', req.ip);
    this.rate.assertSignInAllowed('operator', subject, req.ip);
    try {
      const headers = parseSignedHeaders(req.headers);
      if (headers === undefined) throw new ApiException('unauthenticated');
      const skew = Math.abs(this.clock.now().getTime() - headers.at.getTime());
      if (skew > SIGNATURE_WINDOW_MS) throw new ApiException('unauthenticated');
      const op = operation(headers.at);
      const result = await this.db.withBusiness(randomUUID(), async (trx) => {
        const operator = await this.authorize(trx, headers, req, op);
        return work(trx, operator, headers.at);
      });
      this.rate.clearSignInFailures('operator', subject, req.ip);
      return result;
    } catch (error) {
      if (error instanceof ApiException && error.code === 'unauthenticated') {
        this.rate.recordSignInFailure('operator', subject, req.ip);
        // never the signature, nonce or any header value: only that a request was refused
        this.logger.warn('Operator request refused: not authenticated');
      }
      throw error;
    }
  }

  /** Steps 1 to 3 of the class comment. Throws 401 for anything that does not verify. */
  private async authorize(
    trx: Tx,
    headers: SignedHeaders,
    req: RawRequest,
    op: Operation,
  ): Promise<Operator> {
    const account = await trx
      .selectFrom('operator_account')
      .select(['id', 'handle', 'public_key', 'status'])
      .where('fingerprint', '=', headers.fingerprint)
      .executeTakeFirst();
    if (account === undefined || account.status !== 'active') {
      throw new ApiException('unauthenticated');
    }
    const metadata = { http: `${req.method.toUpperCase()} ${req.target}`, ...op.fields };
    const signedPayload = canonicalJson(
      auditPayload(
        { id: account.id, handle: account.handle, displayName: '' },
        { action: op.action, reason: op.reason, outcome: 'success', metadata },
        headers.at,
        headers.nonce,
      ),
    );
    if (!verifyText(account.public_key, signedPayload, headers.signature)) {
      throw new ApiException('unauthenticated');
    }
    try {
      await trx
        .insertInto('operator_audit')
        .values({
          created_at: headers.at,
          operator: 'operator-api',
          action: op.action,
          reason: op.reason,
          metadata,
          operator_id: account.id,
          outcome: 'success',
          signed_payload: signedPayload,
          signature: headers.signature,
        })
        .execute();
    } catch (error) {
      // the signature is already stored: this exact request was made before (a replay)
      if (isPgError(error) && error.code === '23505') throw new ApiException('unauthenticated');
      throw error;
    }
    return { id: account.id, handle: account.handle };
  }

  /** Who is asking, for throttling only: the claimed key (not a secret) or "none". */
  private subjectOf(req: RawRequest): string {
    const v = req.headers['x-operator-fingerprint'];
    return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v.slice(0, 16) : 'none';
  }
}
