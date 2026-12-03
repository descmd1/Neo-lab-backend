import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createRootLogger, NestPinoLogger } from './logger.js';
import { requestContext } from './request-context.js';

function capture(): { lines: () => Record<string, unknown>[]; stream: Writable } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('structured logger', () => {
  it('writes one JSON object per line with ISO time and level name', () => {
    const out = capture();
    createRootLogger('info', out.stream).info({ a: 1 }, 'hello');
    const [line] = out.lines();
    expect(line).toMatchObject({
      level: 'info',
      msg: 'hello',
      a: 1,
      service: 'afro-inventory-backend',
    });
    expect(String(line?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('attaches the request id of the surrounding request to every line', () => {
    const out = capture();
    const log = createRootLogger('info', out.stream);
    requestContext.run({ requestId: 'req-abc-12345' }, () => {
      log.info('inside');
    });
    log.info('outside');
    const [inside, outside] = out.lines();
    expect(inside?.requestId).toBe('req-abc-12345');
    expect(outside).not.toHaveProperty('requestId');
  });

  it('redacts credentials and tokens', () => {
    const out = capture();
    createRootLogger('info', out.stream).info(
      {
        req: { headers: { authorization: 'Bearer secret-token', cookie: 'sid=secret-cookie' } },
        user: { password: 'secret-password', token: 'secret-token-2' },
        config: { DATABASE_URL: 'postgres://u:secret-db@h/db' },
      },
      'x',
    );
    const text = JSON.stringify(out.lines());
    for (const secret of ['secret-token', 'secret-cookie', 'secret-password', 'secret-db']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[redacted]');
  });

  it('respects the configured level', () => {
    const out = capture();
    const log = createRootLogger('warn', out.stream);
    log.info('hidden');
    log.warn('shown');
    expect(out.lines().map((l) => l.msg)).toEqual(['shown']);
  });

  it('adapts Nest logger calls without leaking stack strings', () => {
    const out = capture();
    const nest = new NestPinoLogger(createRootLogger('trace', out.stream));
    nest.log('started', 'RouterExplorer');
    nest.error('failed', 'Error: x\n    at secret/path.ts:1:1');
    const [a, b] = out.lines();
    expect(a).toMatchObject({ msg: 'started', context: 'RouterExplorer' });
    expect(JSON.stringify(b)).not.toContain('secret/path');
  });
});
