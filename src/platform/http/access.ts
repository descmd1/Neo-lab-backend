import { SetMetadata } from '@nestjs/common';

/**
 * Every route must declare how it is accessed. The global guards deny a route that declares
 * nothing (default deny), so a forgotten decorator can never expose an endpoint.
 */
export const ACCESS_METADATA = 'afro:access';

export type AccessRequirement =
  | { kind: 'public' }
  | { kind: 'operator' }
  | { kind: 'authenticated' }
  | { kind: 'permission'; permission: string };

/** No sign-in needed (health checks, login, registration, accepting a code). */
const PUBLIC: AccessRequirement = { kind: 'public' };
export const Public = () => SetMetadata(ACCESS_METADATA, PUBLIC);

/**
 * For the Platform Operator API. These routes take no business sign-in (a business user's token is
 * not read at all). Instead every handler proves an operator's identity with an Ed25519 signature
 * (see OperatorApiService), and a request without a valid signature is refused with 401.
 */
const OPERATOR: AccessRequirement = { kind: 'operator' };
export const OperatorSigned = () => SetMetadata(ACCESS_METADATA, OPERATOR);
