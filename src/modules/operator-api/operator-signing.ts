/**
 * The wire contract of the Platform Operator API.
 *
 * Every request carries four headers:
 *   X-Operator-Fingerprint  SHA-256 (hex) of the operator's public key (shown in their key file)
 *   X-Operator-Timestamp    the signing time, ISO-8601 with milliseconds, e.g. 2026-12-15T10:00:00.000Z
 *   X-Operator-Nonce        a fresh random UUID for this request
 *   X-Operator-Signature    base64 Ed25519 signature of the text below
 *
 * The signed text is the operator audit record of the action, in the exact form the `operator`
 * command signs (canonical JSON: sorted keys, ISO dates), so the one signature is both the proof of
 * identity and the signed audit trail verified later by `operator audit-verify`:
 *
 *   { v: 1, nonce, at: <timestamp>, action, reason, outcome: 'success', operatorId,
 *     coOperatorId: null, businessId: null, targetUserId: null, channel: null, requestId: null,
 *     metadata: { http: '<METHOD> <request target>', ...the fields of the operation } }
 *
 * `metadata.http` binds the signature to the method and the path (and query) it was made for, and
 * the operation's fields (email, days, id, reason, note) are inside the signed text, so a signature
 * cannot be reused for another operation or with another body. The server rebuilds this text from
 * the request itself, never from anything the client claims about it.
 */
export const OPERATOR_HEADERS = {
  fingerprint: 'x-operator-fingerprint',
  timestamp: 'x-operator-timestamp',
  nonce: 'x-operator-nonce',
  signature: 'x-operator-signature',
} as const;

/** A signature is accepted only this close (either side) to the server's clock. */
export const SIGNATURE_WINDOW_MS = 120_000;

export const OPERATOR_ACTIONS = {
  created: 'operator.registration_invite_created',
  revoked: 'operator.registration_invite_revoked',
  listed: 'operator.registration_invites_listed',
  viewed: 'operator.registration_invite_viewed',
} as const;

export const DEFAULT_CREATE_REASON = 'Registration invitation issued through the operator console';
export const DEFAULT_REVOKE_REASON = 'Registration invitation revoked through the operator console';
export const DEFAULT_INVITE_NOTE = 'Issued through the operator console';
export const READ_REASON = 'Registration invitations read through the operator console';

export const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNATURE_RE = /^[A-Za-z0-9+/]{86}==$/;

export interface SignedHeaders {
  fingerprint: string;
  at: Date;
  nonce: string;
  signature: string;
}

/** Parses the four headers strictly, or returns undefined (the caller answers 401 either way). */
export function parseSignedHeaders(
  headers: Record<string, string | string[] | undefined>,
): SignedHeaders | undefined {
  const one = (name: string): string | undefined => {
    const v = headers[name];
    return typeof v === 'string' ? v : undefined;
  };
  const fingerprint = one(OPERATOR_HEADERS.fingerprint);
  const timestamp = one(OPERATOR_HEADERS.timestamp);
  const nonce = one(OPERATOR_HEADERS.nonce);
  const signature = one(OPERATOR_HEADERS.signature);
  if (
    fingerprint === undefined ||
    timestamp === undefined ||
    nonce === undefined ||
    signature === undefined ||
    !FINGERPRINT_RE.test(fingerprint) ||
    !UUID_RE.test(nonce) ||
    !SIGNATURE_RE.test(signature)
  ) {
    return undefined;
  }
  const at = new Date(timestamp);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== timestamp) return undefined;
  return { fingerprint, at, nonce, signature };
}
