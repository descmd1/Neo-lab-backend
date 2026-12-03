import { describe, expect, it } from 'vitest';
import type { Clock } from '../../platform/clock.js';
import { AttemptLimiter } from './attempt-limiter.js';

class TestClock implements Clock {
  constructor(private ms = Date.UTC(2026, 0, 1)) {}
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

const WINDOW = 60_000;

describe('AttemptLimiter', () => {
  it('is not limited until max events have happened', () => {
    const limiter = new AttemptLimiter(new TestClock(), WINDOW);
    for (let i = 0; i < 4; i++) {
      expect(limiter.isLimited('k', 5)).toBe(false);
      limiter.record('k');
    }
    expect(limiter.isLimited('k', 5)).toBe(false);
    limiter.record('k');
    expect(limiter.isLimited('k', 5)).toBe(true);
  });

  it('counts each key separately', () => {
    const limiter = new AttemptLimiter(new TestClock(), WINDOW);
    for (let i = 0; i < 3; i++) limiter.record('a');
    expect(limiter.isLimited('a', 3)).toBe(true);
    expect(limiter.isLimited('b', 3)).toBe(false);
  });

  it('forgets events once they leave the window (sliding, not fixed)', () => {
    const clock = new TestClock();
    const limiter = new AttemptLimiter(clock, WINDOW);
    limiter.record('k'); // t=0
    clock.advance(30_000);
    limiter.record('k'); // t=30s
    expect(limiter.isLimited('k', 2)).toBe(true);
    clock.advance(30_001); // t=60.001s: the first event has expired, the second has not
    expect(limiter.isLimited('k', 2)).toBe(false);
    expect(limiter.isLimited('k', 1)).toBe(true);
    clock.advance(30_000);
    expect(limiter.isLimited('k', 1)).toBe(false);
  });

  it('an event exactly one window old no longer counts', () => {
    const clock = new TestClock();
    const limiter = new AttemptLimiter(clock, WINDOW);
    limiter.record('k');
    clock.advance(WINDOW - 1);
    expect(limiter.isLimited('k', 1)).toBe(true);
    clock.advance(1);
    expect(limiter.isLimited('k', 1)).toBe(false);
  });

  it('clear forgets a key immediately', () => {
    const limiter = new AttemptLimiter(new TestClock(), WINDOW);
    for (let i = 0; i < 5; i++) limiter.record('k');
    limiter.clear('k');
    expect(limiter.isLimited('k', 1)).toBe(false);
  });

  it('clearing an unknown key is harmless', () => {
    expect(() => {
      new AttemptLimiter(new TestClock(), WINDOW).clear('nothing');
    }).not.toThrow();
  });

  it('keeps memory bounded by dropping the least recently used key', () => {
    const limiter = new AttemptLimiter(new TestClock(), WINDOW, 3);
    limiter.record('a');
    limiter.record('b');
    limiter.record('c');
    limiter.record('a'); // a is now the most recent
    limiter.record('d'); // over the cap: the oldest (b) is dropped
    expect(limiter.isLimited('b', 1)).toBe(false);
    expect(limiter.isLimited('a', 2)).toBe(true);
    expect(limiter.isLimited('c', 1)).toBe(true);
    expect(limiter.isLimited('d', 1)).toBe(true);
  });

  it('does not grow without bound under a flood of distinct keys', () => {
    const limiter = new AttemptLimiter(new TestClock(), WINDOW, 100);
    for (let i = 0; i < 10_000; i++) limiter.record(`key-${i}`);
    expect(limiter.isLimited('key-0', 1)).toBe(false); // evicted
    expect(limiter.isLimited('key-9999', 1)).toBe(true); // retained
  });
});

describe('AttemptLimiter.count and lastEventAt', () => {
  it('report the events inside the window and the time of the latest', () => {
    const clock = new TestClock();
    const limiter = new AttemptLimiter(clock, WINDOW);
    expect(limiter.count('k')).toBe(0);
    expect(limiter.lastEventAt('k')).toBeUndefined();
    const t0 = clock.now().getTime();
    limiter.record('k');
    clock.advance(10_000);
    limiter.record('k');
    expect(limiter.count('k')).toBe(2);
    expect(limiter.lastEventAt('k')).toBe(t0 + 10_000);
    clock.advance(WINDOW - 5_000); // the first event is now outside the window
    expect(limiter.count('k')).toBe(1);
    clock.advance(10_000);
    expect(limiter.count('k')).toBe(0);
    expect(limiter.lastEventAt('k')).toBeUndefined();
  });
});
