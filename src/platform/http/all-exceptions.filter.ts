import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  ApiException,
  ERROR_CODES,
  codeForStatus,
  mapDatabaseError,
  type ErrorBody,
  type ErrorCode,
  type ErrorDetail,
} from './errors.js';

export interface ResolvedError {
  code: ErrorCode;
  message: string;
  details?: ErrorDetail[];
  /** true when the cause is unexpected and must be logged with its stack (server-side only). */
  unexpected: boolean;
}

function hasNumericStatus(err: unknown): err is { statusCode: number } {
  return (
    typeof err === 'object' &&
    err !== null &&
    'statusCode' in err &&
    typeof err.statusCode === 'number'
  );
}

/** Pure mapping from any thrown value to the public error shape. Unit tested. */
export function resolveError(err: unknown): ResolvedError {
  if (err instanceof ApiException) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details === undefined ? {} : { details: err.details }),
      unexpected: false,
    };
  }
  if (err instanceof HttpException) {
    const code = codeForStatus(err.getStatus());
    return { code, message: ERROR_CODES[code].message, unexpected: code === 'internal_error' };
  }
  const dbCode = mapDatabaseError(err);
  if (dbCode !== undefined) {
    return {
      code: dbCode,
      message: ERROR_CODES[dbCode].message,
      unexpected: dbCode === 'service_unavailable',
    };
  }
  // Fastify parser/size errors (invalid JSON, body too large, wrong content type) carry a status.
  if (hasNumericStatus(err) && err.statusCode >= 400 && err.statusCode < 500) {
    const code = codeForStatus(err.statusCode);
    return { code, message: ERROR_CODES[code].message, unexpected: false };
  }
  return {
    code: 'internal_error',
    message: ERROR_CODES.internal_error.message,
    unexpected: true,
  };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const request = http.getRequest<FastifyRequest>();
    const resolved = resolveError(exception);

    if (resolved.unexpected) {
      // Stack and cause stay in server logs; the client only ever sees the generic message.
      request.log.error({ err: exception }, 'unhandled error');
    }

    const body: ErrorBody = {
      code: resolved.code,
      message: resolved.message,
      requestId: request.id,
      ...(resolved.details === undefined ? {} : { details: resolved.details }),
    };
    void reply.status(ERROR_CODES[resolved.code].status).send(body);
  }
}
