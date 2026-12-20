import { Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import {
  ACCESS_METADATA,
  type AccessRequirement,
  type OperatorStage,
} from '../../platform/http/access.js';
import { ApiException } from '../../platform/http/errors.js';
import { requestContext } from '../../platform/logging/request-context.js';
import {
  AUDIT_DENIED_METADATA,
  PASSWORD_CHANGE_OPEN_METADATA,
  type AuditDeniedRule,
} from './access.decorators.js';
import { AuditService } from './audit.service.js';
import type { AuthContext } from './auth-context.js';
import { can, isPermission } from './rbac/permissions.js';
import { OperatorSessionService } from './operator-session.service.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OPERATOR_BEARER_RE = /^Bearer (ops\.[A-Za-z0-9_-]{43})$/;

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

/**
 * Global guard, in this order:
 *   1. default deny: a route that declares no access rule is refused (and logged as a bug);
 *   2. public routes pass;
 *   3. otherwise the bearer token is verified, the session and user are re-checked in the
 *      database, and the caller is attached to the request;
 *   4. permission routes additionally require the role to hold the permission. A route marked
 *      with `AuditDenied` also gets an audit record of the refusal, written before the 403; a
 *      failure to write it is logged and the request is still refused.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly logger = new Logger(AccessGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly operatorSessions: OperatorSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return false;
    const requirement = this.reflector.getAllAndOverride<AccessRequirement | undefined>(
      ACCESS_METADATA,
      [context.getHandler(), context.getClass()],
    );
    if (requirement === undefined) {
      this.logger.error(
        `Route ${context.getClass().name}.${context.getHandler().name} declares no access rule; denied`,
      );
      throw new ApiException('forbidden');
    }
    if (requirement.kind === 'public') return true;
    if (requirement.kind === 'operator')
      return this.authenticateOperator(context, requirement.stages);

    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const header = request.headers.authorization;
    const token = typeof header === 'string' ? BEARER_RE.exec(header)?.[1] : undefined;
    if (token === undefined) throw new ApiException('unauthenticated');

    const claims = await this.tokens.verify(token);
    if (claims === undefined) throw new ApiException('unauthenticated');
    const auth = await this.sessions.authenticate(claims);
    if (auth === undefined) throw new ApiException('unauthenticated');

    request.auth = auth;
    const store = requestContext.getStore();
    if (store !== undefined) {
      store.businessId = auth.businessId;
      store.userId = auth.userId;
    }

    // D-073: a temporary password opens nothing but /me and change-password
    if (
      auth.mustChangePassword &&
      this.reflector.getAllAndOverride<boolean | undefined>(PASSWORD_CHANGE_OPEN_METADATA, [
        context.getHandler(),
        context.getClass(),
      ]) !== true
    ) {
      throw new ApiException('password_change_required');
    }

    if (requirement.kind === 'permission') {
      if (!isPermission(requirement.permission) || !can(auth.role, requirement.permission)) {
        this.logger.warn(`Denied ${auth.role} on ${requirement.permission}`);
        const rule = this.reflector.getAllAndOverride<AuditDeniedRule | undefined>(
          AUDIT_DENIED_METADATA,
          [context.getHandler(), context.getClass()],
        );
        if (rule !== undefined)
          await this.recordDenial(rule, auth, request, requirement.permission);
        throw new ApiException('forbidden');
      }
    }
    return true;
  }

  /**
   * Platform Operator routes: an `ops.` bearer token for a live session in an allowed stage. A business
   * access token is not even looked at (it is a JWT, an operator token is not), so neither kind of
   * credential can ever open the other's routes.
   */
  private async authenticateOperator(
    context: ExecutionContext,
    stages: readonly OperatorStage[],
  ): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const header = request.headers.authorization;
    const token = typeof header === 'string' ? OPERATOR_BEARER_RE.exec(header)?.[1] : undefined;
    if (token === undefined) throw new ApiException('unauthenticated');
    const operator = await this.operatorSessions.authenticate(token, stages);
    if (operator === undefined) throw new ApiException('unauthenticated');
    request.operator = operator;
    return true;
  }

  /** Never throws: the caller refuses the request whatever happens here. */
  private async recordDenial(
    rule: AuditDeniedRule,
    auth: AuthContext,
    request: FastifyRequest,
    permission: string,
  ): Promise<void> {
    const params = (request.params ?? {}) as Record<string, unknown>;
    const raw = rule.resourceParam === undefined ? undefined : params[rule.resourceParam];
    const resourceId = typeof raw === 'string' && UUID_RE.test(raw) ? raw.toLowerCase() : null;
    try {
      await this.audit.recordStandalone({
        businessId: auth.businessId,
        actorUserId: auth.userId,
        action: rule.action,
        outcome: 'denied',
        metadata: {
          permission,
          role: auth.role,
          resourceType: rule.resourceType,
          resourceId,
          deviceId: auth.deviceId,
        },
      });
    } catch {
      this.logger.error(`Could not write the audit record for a denied ${rule.action}`);
    }
  }
}
