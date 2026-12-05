import { Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { ACCESS_METADATA, type AccessRequirement } from '../../platform/http/access.js';
import { ApiException } from '../../platform/http/errors.js';
import { requestContext } from '../../platform/logging/request-context.js';
import { can, isPermission } from './rbac/permissions.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

/**
 * Global guard, in this order:
 *   1. default deny: a route that declares no access rule is refused (and logged as a bug);
 *   2. public routes pass;
 *   3. otherwise the bearer token is verified, the session and user are re-checked in the
 *      database, and the caller is attached to the request;
 *   4. permission routes additionally require the role to hold the permission.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly logger = new Logger(AccessGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly sessions: SessionService,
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

    if (requirement.kind === 'permission') {
      if (!isPermission(requirement.permission) || !can(auth.role, requirement.permission)) {
        this.logger.warn(`Denied ${auth.role} on ${requirement.permission}`);
        throw new ApiException('forbidden');
      }
    }
    return true;
  }
}
