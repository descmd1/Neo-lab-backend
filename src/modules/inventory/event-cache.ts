import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../../platform/config/config.js';
import type { Tx } from '../../platform/database/database.js';
import type { StockEvent } from './domain/contract.js';
import type { ProjectionState } from './domain/projection.js';

/** Loads the events of the current business (row-level security) with `seq` above `afterSeq`. */
export type EventLoader = (
  trx: Tx,
  afterSeq?: string,
) => Promise<{ seq: string; event: StockEvent }[]>;

export interface CachedLog {
  events: StockEvent[];
  /** replays the log, reusing the last result while nothing it depends on has changed */
  state(key: string, replay: () => ProjectionState): ProjectionState;
}

interface Entry {
  events: StockEvent[];
  maxSeq: bigint;
  state?: { key: string; value: ProjectionState };
}

const inReplayOrder = (a: StockEvent, b: StockEvent): number =>
  a.occurredAt < b.occurredAt
    ? -1
    : a.occurredAt > b.occurredAt
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/**
 * Keeps each business's stock log in memory so it is not read and converted again on every
 * request (D-081). Safe because `stock_event` is append-only and `seq` is given out under the
 * business's row lock, so committed events never change and never appear below one already seen.
 *
 *  - Every use first asks the database (under row-level security) how many events there are and
 *    the highest `seq`; only newer ones are fetched. A count that does not add up reloads all.
 *  - A transaction that has written anything never stores here: its events could be rolled back.
 *  - Bounded by the total number of events, least recently used first out. It is only a cache:
 *    every answer is the same without it.
 *
 * Callers must not change the events or the state they are given.
 */
@Injectable()
export class StockEventCache {
  private readonly entries = new Map<string, Entry>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** how many events are held now, across all businesses */
  get size(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.events.length;
    return n;
  }

  async read(
    trx: Tx,
    businessId: string,
    types: readonly StockEvent['type'][],
    load: EventLoader,
  ): Promise<CachedLog> {
    if (this.config.stockCacheMaxEvents === 0) {
      const events = (await load(trx)).map((r) => r.event);
      return { events, state: (_key, replay) => replay() };
    }
    const probe = await trx
      .selectFrom('stock_event')
      .select([sql<string>`count(*)`.as('n'), sql<string | null>`max(seq)`.as('max')])
      .where('type', 'in', types)
      .executeTakeFirstOrThrow();
    const count = Number(probe.n);
    const maxSeq = BigInt(probe.max ?? '0');

    let entry = this.entries.get(businessId);
    if (entry !== undefined && (entry.events.length !== count || entry.maxSeq !== maxSeq)) {
      entry = entry.maxSeq < maxSeq ? await this.extend(trx, entry, load) : undefined;
      // something was added below the highest number already seen, or removed: read everything
      if (entry !== undefined && entry.events.length < count) entry = undefined;
    }
    entry ??= await this.full(trx, load);

    // a transaction id exists only once the transaction has written or locked a row
    const tx = await sql<{ written: boolean }>`
      select pg_current_xact_id_if_assigned() is not null as written`.execute(trx);
    const keep = tx.rows[0]?.written === false;
    if (keep) this.store(businessId, entry);

    const held = entry;
    return {
      events: held.events,
      state: (key, replay) => {
        const full = `${held.events.length}:${held.maxSeq}:${key}`;
        if (held.state?.key === full) return held.state.value;
        const value = replay();
        if (keep) held.state = { key: full, value };
        return value;
      },
    };
  }

  private async full(trx: Tx, load: EventLoader): Promise<Entry> {
    const rows = await load(trx);
    return {
      // sorted the same way as after an incremental load
      events: rows.map((r) => r.event).sort(inReplayOrder),
      maxSeq: rows.reduce((m, r) => (BigInt(r.seq) > m ? BigInt(r.seq) : m), 0n),
    };
  }

  private async extend(trx: Tx, entry: Entry, load: EventLoader): Promise<Entry> {
    const rows = await load(trx, entry.maxSeq.toString());
    // a new array: the old one may still be in use by another request
    return {
      events: [...entry.events, ...rows.map((r) => r.event)].sort(inReplayOrder),
      maxSeq: rows.reduce((m, r) => (BigInt(r.seq) > m ? BigInt(r.seq) : m), entry.maxSeq),
    };
  }

  private store(businessId: string, entry: Entry): void {
    this.entries.delete(businessId); // re-insert so Map order tracks recency
    if (entry.events.length > this.config.stockCacheMaxEvents) return;
    this.entries.set(businessId, entry);
    let total = this.size;
    for (const [id, e] of this.entries) {
      if (total <= this.config.stockCacheMaxEvents) break;
      this.entries.delete(id);
      total -= e.events.length;
    }
  }
}
