import { SetMetadata } from '@nestjs/common';

/**
 * Every route must declare how it is accessed. The global guards deny a route that declares
 * nothing (default deny), so a forgotten decorator can never expose an endpoint.
 */
export const ACCESS_METADATA = 'afro:access';

/** How far a Platform Operator sign-in has got (see OperatorSessionService). */
export type OperatorStage = 'password_change' | 'mfa_enrolment' | 'mfa_required' | 'active';

export type AccessRequirement =
  | { kind: 'public' }
  | { kind: 'operator'; stages: readonly OperatorStage[] }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permission: string };

/** No sign-in needed (health checks, login, registration, accepting a code). */
const PUBLIC: AccessRequirement = { kind: 'public' };
export const Public = () => SetMetadata(ACCESS_METADATA, PUBLIC);

/**
 * Platform Operator routes. They take NO business sign-in (a business token is never read): the caller
 * must hold an operator session, and only one in one of the listed stages. The global guard checks it
 * (default deny still applies), so a handler cannot forget to.
 */
export const OperatorSession = (...stages: OperatorStage[]) =>
  SetMetadata(ACCESS_METADATA, { kind: 'operator', stages } satisfies AccessRequirement);
