/**
 * Stable, documented error contract. Every non-2xx response has this body:
 *   { code, message, requestId, details? }
 * `code` values are part of the public API and never change meaning; `message` is plain English
 * meant for end users and may be reworded. Nothing here ever carries stack traces, SQL text,
 * constraint or table names.
 */
export const ERROR_CODES = {
  bad_request: { status: 400, message: 'The request could not be understood.' },
  validation_failed: { status: 400, message: 'Some of the information sent is not valid.' },
  unauthenticated: { status: 401, message: 'Please sign in to continue.' },
  invalid_credentials: {
    status: 401,
    message: 'The email, phone number or password is not correct.',
  },
  forbidden: { status: 403, message: 'You do not have permission to do this.' },
  password_change_required: {
    status: 403,
    message: 'Choose your own password before continuing.',
  },
  user_mismatch: {
    status: 403,
    message: 'This was made by someone else and can only be sent when they are signed in.',
  },
  wrong_business: { status: 403, message: 'This belongs to a different business.' },
  account_deactivated: { status: 403, message: 'This account has been deactivated.' },
  not_found: { status: 404, message: 'We could not find what you asked for.' },
  method_not_allowed: { status: 405, message: 'That action is not supported here.' },
  invalid_code: { status: 400, message: 'This code is not valid.' },
  code_expired: { status: 410, message: 'This code has expired. Ask for a new one.' },
  code_used: { status: 410, message: 'This code has already been used.' },
  conflict: { status: 409, message: 'That conflicts with something that already exists.' },
  idempotency_conflict: {
    status: 409,
    message:
      'Something with this id was already sent with different content. The original was kept.',
  },
  stale_count_unacknowledged: {
    status: 409,
    message:
      'Stock changed since this count was made, or it is old. Check the changes, then confirm again.',
  },
  immutable_record: { status: 409, message: 'This record cannot be changed or removed.' },
  payload_too_large: { status: 413, message: 'The request is too large.' },
  unsupported_media_type: { status: 415, message: 'That content type is not supported.' },
  invalid_reference: {
    status: 422,
    message: 'The request refers to something that does not exist.',
  },
  constraint_violation: { status: 422, message: 'The request breaks a rule of the system.' },
  rate_limited: { status: 429, message: 'Too many requests. Please slow down and try again.' },
  internal_error: { status: 500, message: 'Something went wrong on our side. Please try again.' },
  service_unavailable: {
    status: 503,
    message: 'The service is temporarily unavailable. Please try again shortly.',
  },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export interface ErrorDetail {
  /** Dotted path of the offending field, e.g. "items.0.quantity". Never contains the value. */
  field: string;
  /** Machine-readable rule name, e.g. "isPositive". */
  rule: string;
  message: string;
  /** on `duplicate_name`: the product of this business that already has the name */
  existingProductId?: string;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  details?: ErrorDetail[];
}

/** Throw this from application code to produce a documented error response. */
export class ApiException extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message?: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message ?? ERROR_CODES[code].message);
    this.name = 'ApiException';
    this.status = ERROR_CODES[code].status;
  }
}

const STATUS_TO_CODE: Record<number, ErrorCode> = {
  400: 'bad_request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
  503: 'service_unavailable',
};

export function codeForStatus(status: number): ErrorCode {
  return STATUS_TO_CODE[status] ?? (status >= 500 ? 'internal_error' : 'bad_request');
}

/** SQLSTATE of the exception raised by the append-only triggers (see migrations). */
export const IMMUTABLE_SQLSTATE = 'AF001';

interface PgLikeError {
  code: string;
}

export function isPgError(err: unknown): err is PgLikeError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    /^[0-9A-Z]{5}$/.test(err.code)
  );
}

/**
 * Maps a PostgreSQL error to a safe API error code, or undefined when it is not one we translate
 * (the caller then treats it as an internal error and logs it, without exposing it).
 */
export function mapDatabaseError(err: unknown): ErrorCode | undefined {
  if (!isPgError(err)) return undefined;
  const c = err.code;
  if (c === IMMUTABLE_SQLSTATE) return 'immutable_record';
  if (c === '23505') return 'conflict';
  if (c === '23503') return 'invalid_reference';
  if (c === '23502' || c === '23514' || c === '23P01' || c.startsWith('22')) {
    return c === '22P02' ? 'bad_request' : 'constraint_violation';
  }
  // deadlock or serialization failure: the transaction was rolled back whole, so trying again is
  // safe. A 409 would tell a client the request was refused for good (D-090).
  if (c === '40001' || c === '40P01') return 'service_unavailable';
  if (c.startsWith('08') || c === '57014' || c === '57P01' || c === '53300') {
    return 'service_unavailable';
  }
  return undefined;
}
