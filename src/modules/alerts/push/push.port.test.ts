import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DisabledPush,
  MAX_DELIVERY_ATTEMPTS,
  classifyPushStatus,
  isAcceptablePushEndpoint,
  retryDelayMs,
  sendWithTimeout,
  type PushPort,
} from './push.port.js';

const target = { endpoint: 'https://push.example.com/x', p256dh: 'abcdefgh', auth: 'abcdefgh' };
const message = { title: 't', body: 'b', tag: 'p' };

describe('classifying a push service answer', () => {
  it.each([200, 201, 202])('treats %i as sent', (s) => {
    expect(classifyPushStatus(s)).toEqual({ kind: 'sent' });
  });
  it.each([404, 410])('treats %i as a subscription that is gone', (s) => {
    expect(classifyPushStatus(s)).toMatchObject({ kind: 'gone', statusCode: s });
  });
  it.each([408, 429, 500, 502, 503, 504])('treats %i as temporary', (s) => {
    expect(classifyPushStatus(s)).toMatchObject({ kind: 'retry', statusCode: s });
  });
  it.each([400, 401, 403, 413])('treats %i as permanent', (s) => {
    expect(classifyPushStatus(s)).toMatchObject({ kind: 'permanent', statusCode: s });
  });
});

describe('retry policy', () => {
  it('waits longer after each failure and caps the delay', () => {
    const delays = [1, 2, 3, 4, 5, 9].map(retryDelayMs);
    expect(delays).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 7_200_000, 7_200_000]);
  });
  it('gives up after a fixed number of tries', () => {
    expect(MAX_DELIVERY_ATTEMPTS).toBe(5);
  });
});

describe('endpoint check', () => {
  it('accepts an https push service name', () => {
    expect(isAcceptablePushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(isAcceptablePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(
      true,
    );
  });
  it.each([
    'http://push.example.com/x',
    'https://localhost/x',
    'https://printer.local/x',
    'https://127.0.0.1/x',
    'https://10.0.0.5/x',
    'https://[::1]/x',
    'https://user:pw@push.example.com/x',
    'https://intranet/x',
    'ftp://push.example.com/x',
    'not a url',
    `https://push.example.com/${'a'.repeat(2100)}`,
  ])('rejects %s', (u) => {
    expect(isAcceptablePushEndpoint(u)).toBe(false);
  });
});

describe('sending with a timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes the provider answer through', async () => {
    const port: PushPort = { configured: true, send: () => Promise.resolve({ kind: 'sent' }) };
    expect(await sendWithTimeout(port, target, message, 1000)).toEqual({ kind: 'sent' });
  });

  it('turns a hung provider into a temporary timeout and aborts it', async () => {
    let signal: AbortSignal | undefined;
    const port: PushPort = {
      configured: true,
      send: (_t, _m, s) => {
        signal = s;
        return new Promise(() => undefined);
      },
    };
    const p = sendWithTimeout(port, target, message, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toEqual({ kind: 'retry', errorClass: 'timeout' });
    expect(signal?.aborted).toBe(true);
  });

  it('turns a throw into a temporary failure without keeping its text', async () => {
    const port: PushPort = {
      configured: true,
      send: () => Promise.reject(new Error('secret-token-in-message')),
    };
    const out = await sendWithTimeout(port, target, message, 1000);
    expect(out).toEqual({ kind: 'retry', errorClass: 'provider_error' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('the disabled provider is not configured and refuses to send', async () => {
    const d = new DisabledPush();
    expect(d.configured).toBe(false);
    await expect(d.send()).rejects.toThrow();
  });
});
