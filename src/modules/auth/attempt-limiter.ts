import type { Clock } from '../../platform/clock.js';

/**
 * Counts events per key inside a sliding window. Used to slow down password guessing and abuse of
 * the unauthenticated endpoints.
 *
 * Limits: this is in process memory, so with several API instances each keeps its own counts and
 * the effective limit is multiplied by the instance count; counts reset on restart. Acceptable for
 * a single-instance pilot, and recorded as an open point (D-030). Memory is bounded: the number of
 * tracked keys is capped and the oldest are dropped first.
 */
export class AttemptLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(
    private readonly clock: Clock,
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** Records one event for the key. */
  record(key: string): void {
    const now = this.clock.now().getTime();
    const list = this.live(key, now);
    list.push(now);
    this.events.delete(key); // re-insert so Map order tracks recency
    this.events.set(key, list);
    if (this.events.size > this.maxKeys) {
      const oldest = this.events.keys().next();
      if (oldest.done !== true) this.events.delete(oldest.value);
    }
  }

  /** True once the key has `max` or more events inside the window. */
  isLimited(key: string, max: number): boolean {
    return this.live(key, this.clock.now().getTime()).length >= max;
  }

  /** Events for the key inside the window. */
  count(key: string): number {
    return this.live(key, this.clock.now().getTime()).length;
  }

  /** Time of the most recent event inside the window, or undefined when there is none. */
  lastEventAt(key: string): number | undefined {
    return this.live(key, this.clock.now().getTime()).at(-1);
  }

  /** Forgets a key (called after a successful sign-in). */
  clear(key: string): void {
    this.events.delete(key);
  }

  private live(key: string, now: number): number[] {
    const list = this.events.get(key) ?? [];
    const cutoff = now - this.windowMs;
    const first = list.findIndex((t) => t > cutoff);
    const kept = first === -1 ? [] : list.slice(first);
    if (kept.length === 0) this.events.delete(key);
    return kept;
  }
}
