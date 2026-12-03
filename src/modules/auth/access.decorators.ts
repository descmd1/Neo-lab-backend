import {
  applyDecorators,
  createParamDecorator,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { ACCESS_METADATA, type AccessRequirement } from '../../platform/http/access.js';
import { ErrorResponseDto } from '../../platform/http/error-response.dto.js';
import { ApiException } from '../../platform/http/errors.js';
import type { AuthContext } from './auth-context.js';
import type { Permission } from './rbac/permissions.js';

export const BEARER_SCHEME = 'bearer';

const unauthenticated = ApiResponse({
  status: 401,
  type: ErrorResponseDto,
  description: 'Missing, invalid or expired access token, or the session was ended.',
});
const forbidden = ApiResponse({
  status: 403,
  type: ErrorResponseDto,
  description: 'Signed in, but the role does not allow this.',
});

const AUTHENTICATED: AccessRequirement = { kind: 'authenticated' };
const permissionRule = (permission: Permission): AccessRequirement => ({
  kind: 'permission',
  permission,
});

/** Any signed-in, active user, whatever the role. */
export const Authenticated = () =>
  applyDecorators(
    SetMetadata(ACCESS_METADATA, AUTHENTICATED),
    ApiBearerAuth(BEARER_SCHEME),
    unauthenticated,
  );

/** A signed-in user whose role holds the permission (see rbac/permissions.ts, decision D-012). */
export const RequirePermission = (permission: Permission) =>
  applyDecorators(
    SetMetadata(ACCESS_METADATA, permissionRule(permission)),
    ApiBearerAuth(BEARER_SCHEME),
    unauthenticated,
    forbidden,
  );

/**
 * The authenticated caller. The business id here is the only tenant identifier any handler may
 * use: it comes from the verified token and the database, never from the URL, body or a header.
 */
export const CurrentAuth = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthContext => {
    const request = ctx.switchToHttp().getRequest<FastifyRequest>();
    if (request.auth === undefined) throw new ApiException('unauthenticated');
    return request.auth;
  },
);
