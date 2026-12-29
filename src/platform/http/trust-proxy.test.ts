import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { trustProxyOption } from './trust-proxy.js';

async function clientAddress(
  setting: boolean | number,
  socket: string,
  forwardedFor: string | undefined,
): Promise<string> {
  const app = Fastify({ trustProxy: trustProxyOption(setting) });
  app.get('/ip', (req) => ({ ip: req.ip }));
  const res = await app.inject({
    method: 'GET',
    url: '/ip',
    remoteAddress: socket,
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
  });
  await app.close();
  return res.json<{ ip: string }>().ip;
}

describe('trustProxyOption (TRUST_PROXY)', () => {
  it('false: the socket address is used and X-Forwarded-For is ignored', async () => {
    expect(await clientAddress(false, '10.0.0.1', '203.0.113.9')).toBe('10.0.0.1');
  });

  it('one hop: the address the proxy appended is used, and anything the client typed before it is ignored', async () => {
    expect(await clientAddress(1, '10.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
    // a client sends a forged first entry; the proxy appends the real one
    expect(await clientAddress(1, '10.0.0.1', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
    expect(await clientAddress(1, '10.0.0.1', '1.1.1.1, 6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('two hops: the address the outer proxy saw is used, still ignoring forged leading entries', async () => {
    // client 203.0.113.9 -> outer proxy 198.51.100.7 (appends the client) -> inner proxy 10.0.0.2 (appends the outer)
    expect(await clientAddress(2, '10.0.0.1', '6.6.6.6, 203.0.113.9, 10.0.0.2')).toBe(
      '203.0.113.9',
    );
  });

  it('with no X-Forwarded-For the socket address is used', async () => {
    expect(await clientAddress(1, '10.0.0.1', undefined)).toBe('10.0.0.1');
  });

  it("'true' (development only) trusts the first entry, which a client can forge: this is why it is refused when deployed", async () => {
    expect(await clientAddress(true, '10.0.0.1', '6.6.6.6, 203.0.113.9')).toBe('6.6.6.6');
  });
});
