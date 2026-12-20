import type { Role } from './rbac/permissions.js';

/** The authenticated caller, rebuilt from the database on every request (never from the token). */
export interface AuthContext {
  userId: string;
  businessId: string;
  role: Role;
  displayName: string;
  sessionId: string;
  deviceId: string;
  /** D-073: signed in with a temporary password; only /me and change-password are open until changed */
  mustChangePassword: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}
