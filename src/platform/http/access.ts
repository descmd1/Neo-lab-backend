import { SetMetadata } from '@nestjs/common';

/**
 * Every route must declare how it is accessed. The global guards deny a route that declares
 * nothing (default deny), so a forgotten decorator can never expose an endpoint.
 */
export const ACCESS_METADATA = 'afro:access';

export type AccessRequirement =
  { kind: 'public' } | { kind: 'authenticated' } | { kind: 'permission'; permission: string };

/** No sign-in needed (health checks, login, registration, accepting a code). */
const PUBLIC: AccessRequirement = { kind: 'public' };
export const Public = () => SetMetadata(ACCESS_METADATA, PUBLIC);
