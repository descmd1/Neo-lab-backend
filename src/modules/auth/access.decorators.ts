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
import type { AuditAction } from './audit.service.js';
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

export const AUDIT_DENIED_METADATA = 'afro:audit-denied';

export interface AuditDeniedRule {
  /** the audit action written when the permission check refuses this route */
  action: AuditAction;
  /** what the route acts on, e.g. "count_review" */
  resourceType: string;
  /** the route parameter holding the resource id (recorded only if it is a UUID) */
  resourceParam?: string;
}

/**
 * On a `RequirePermission` route: when the caller's role lacks the permission, the guard writes this
 * audit record (actor, business, action, resource; never the request body) before answering 403.
 * Recording never grants access: if it fails, the request is still refused.
 */
export const AuditDenied = (rule: AuditDeniedRule) => SetMetadata(AUDIT_DENIED_METADATA, rule);

export const PASSWORD_CHANGE_OPEN_METADATA = 'afro:password-change-open';

/**
 * D-073: a person signed in with a temporary password (an account an owner or admin created for
 * them) may call ONLY routes marked with this until they choose their own password. Every other
 * authenticated route answers 403 `password_change_required`.
 */
export const OpenDuringPasswordChange = () => SetMetadata(PASSWORD_CHANGE_OPEN_METADATA, true);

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
