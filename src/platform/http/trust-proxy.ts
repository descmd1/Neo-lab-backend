import type { FastifyServerOptions } from 'fastify';

type TrustProxy = NonNullable<FastifyServerOptions['trustProxy']>;

/**
 * Turns the TRUST_PROXY setting into Fastify's `trustProxy` option.
 *
 * A number means "this many reverse proxies sit in front of the API": the client address is the entry that
 * many hops from the RIGHT of X-Forwarded-For, i.e. the one the outermost proxy appended itself. Entries a
 * client typed in front of it are ignored, so a client cannot choose its own rate-limit address.
 *
 * Fastify's own numeric form is not used: in Fastify 5 a bare number trusts nothing (it fails closed), which
 * would silently make every client share the proxy's address. A trust function gives the documented meaning.
 *
 * This assumes the API can only be reached through those proxies (the hosting platform's private routing).
 * It cannot tell a proxy from a direct caller, so an API that is also open to the internet directly must use
 * TRUST_PROXY=false.
 */
export function trustProxyOption(setting: boolean | number): TrustProxy {
  if (typeof setting === 'number') {
    const hops = setting;
    return (_address: string, hop: number) => hop < hops;
  }
  return setting;
}
