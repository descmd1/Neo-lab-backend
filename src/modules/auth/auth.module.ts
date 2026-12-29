import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AccessGuard } from './access.guard.js';
import { AuditService } from './audit.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { CostRedactionInterceptor } from './cost-redaction.interceptor.js';
import { GoogleIdTokenVerifier } from './google-id-token.js';
import { OperatorSessionService } from './operator-session.service.js';
import { PasswordService } from './password.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';

/**
 * Authentication and authorization. Registers the global default-deny guard and the cost
 * redaction interceptor, so every route in the application is covered, including future ones.
 */
@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    SessionService,
    OperatorSessionService,
    AuditService,
    RateLimitService,
    GoogleIdTokenVerifier,
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_INTERCEPTOR, useClass: CostRedactionInterceptor },
  ],
  exports: [
    PasswordService,
    SessionService,
    OperatorSessionService,
    AuditService,
    RateLimitService,
    GoogleIdTokenVerifier,
  ],
})
export class AuthModule {}
