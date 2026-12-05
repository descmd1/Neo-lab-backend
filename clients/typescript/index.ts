import createClient, { type ClientOptions } from 'openapi-fetch';
import type { paths } from './schema.js';

export type { paths, components, operations } from './schema.js';

/**
 * Typed fetch client for the Afro Food Inventory API.
 * `schema.d.ts` is generated from openapi/openapi.json (pnpm client:generate); do not edit it.
 */
export function createApiClient(options: ClientOptions) {
  return createClient<paths>(options);
}
