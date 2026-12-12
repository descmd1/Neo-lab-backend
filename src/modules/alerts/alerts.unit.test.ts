import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertsScheduler } from '../../alerts-scheduler.js';
import { nextAlertStatus } from './alerts.service.js';
import { alertPatchSchema, pushSubscriptionSchema } from './alerts.schemas.js';
import { composeNotice, noticeKey } from './push-delivery.service.js';

describe('alert read and dismiss transitions', () => {
  it('open can become read or dismissed', () => {
    expect(nextAlertStatus('open', 'read')).toEqual({ status: 'read', changed: true });
    expect(nextAlertStatus('open', 'dismissed')).toEqual({ status: 'dismissed', changed: true });
  });
  it('read can become dismissed', () => {
    expect(nextAlertStatus('read', 'dismissed')).toEqual({ status: 'dismissed', changed: true });
  });
  it('repeating the same state is accepted and changes nothing', () => {
    expect(nextAlertStatus('read', 'read')).toEqual({ status: 'read', changed: false });
    expect(nextAlertStatus('dismissed', 'dismissed')).toEqual({
      status: 'dismissed',
      changed: false,
    });
  });
  it('a dismissed alert cannot go back to read', () => {
    expect(nextAlertStatus('dismissed', 'read')).toBe('invalid');
  });
  it('the request body accepts only read or dismissed and nothing else', () => {
    expect(alertPatchSchema.safeParse({ status: 'read' }).success).toBe(true);
    expect(alertPatchSchema.safeParse({ status: 'open' }).success).toBe(false);
    expect(alertPatchSchema.safeParse({ status: 'read', businessId: 'x' }).success).toBe(false);
    expect(alertPatchSchema.safeParse({}).success).toBe(false);
  });
});

// synthetic, generated per run: never a real key
const fakeKey = (bytes: number): string => randomBytes(bytes).toString('base64url');

describe('push subscription validation', () => {
  const good = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    keys: { p256dh: fakeKey(65), auth: fakeKey(16) },
  };
  it('accepts the browser shape, with the optional fields', () => {
    expect(pushSubscriptionSchema.safeParse(good).success).toBe(true);
    expect(
      pushSubscriptionSchema.safeParse({ ...good, expirationTime: null, userAgent: 'Chrome' })
        .success,
    ).toBe(true);
  });
  it('rejects a non-https or private endpoint, bad keys and unknown fields', () => {
    expect(
      pushSubscriptionSchema.safeParse({ ...good, endpoint: 'http://x.example.com/a' }).success,
    ).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({ ...good, endpoint: 'https://127.0.0.1/a' }).success,
    ).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({ ...good, keys: { ...good.keys, auth: 'not base64!' } })
        .success,
    ).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({ ...good, keys: { p256dh: good.keys.p256dh } }).success,
    ).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ ...good, businessId: 'x' }).success).toBe(false);
    expect(pushSubscriptionSchema.safeParse({}).success).toBe(false);
  });
});

describe('push deduplication key and notice text', () => {
  it('is one key per business, product and local day', () => {
    expect(noticeKey('b1', 'p1', '2030-01-02')).toBe('b1:p1:2030-01-02');
    expect(noticeKey('b1', 'p1', '2030-01-03')).not.toBe(noticeKey('b1', 'p1', '2030-01-02'));
    expect(noticeKey('b2', 'p1', '2030-01-02')).not.toBe(noticeKey('b1', 'p1', '2030-01-02'));
    expect(noticeKey('b1', 'p2', '2030-01-02')).not.toBe(noticeKey('b1', 'p1', '2030-01-02'));
  });
  it('lists every active reason for one product in a single notice', () => {
    const n = composeNotice(['Milk is low: 2 kg left', 'Milk: 2 kg expire in 1 d']);
    expect(n.title).toBe('Stock alerts');
    expect(n.body).toBe('Milk is low: 2 kg left; Milk: 2 kg expire in 1 d');
    expect(composeNotice(['Milk is low: 2 kg left']).title).toBe('Stock alert');
  });
  it('keeps the notice within its limit', () => {
    expect(composeNotice(['x'.repeat(900)]).body).toHaveLength(500);
  });
});

describe('alerts scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const summary = {
    businesses: 0,
    skippedBusy: 0,
    failed: 0,
    alertsCreated: 0,
    alertsResolved: 0,
    noticesMade: 0,
    delivery: { sent: 0, retried: 0, dead: 0, gone: 0, skipped: 0 },
  };
  const log = { info: vi.fn(), error: vi.fn() };

  it('runs at once, then every interval, and never two passes at the same time', async () => {
    let running = 0;
    let peak = 0;
    let calls = 0;
    const job = {
      runOnce: async () => {
        calls += 1;
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 50));
        running -= 1;
        return summary;
      },
    };
    const s = new AlertsScheduler(job, 1000, log);
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1050);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1050);
    expect(calls).toBe(3);
    expect(peak).toBe(1);
    const stopping = s.stop();
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(3);
  });

  it('keeps going after a pass throws, logging only the error class', async () => {
    let calls = 0;
    const job = {
      runOnce: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new TypeError('boom with data'))
          : Promise.resolve(summary);
      },
    };
    const s = new AlertsScheduler(job, 1000, log);
    s.start();
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(2);
    expect(JSON.stringify(log.error.mock.calls)).toContain('TypeError');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('boom');
    await s.stop();
  });
});
