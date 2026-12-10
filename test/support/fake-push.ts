import type {
  PushMessage,
  PushOutcome,
  PushPort,
  PushTarget,
} from '../../src/modules/alerts/push/push.port.js';

/**
 * A scripted web push provider for tests. It records every message it is asked to send and answers
 * with queued outcomes (default: sent). It never talks to a network and it is NOT evidence that any
 * real provider works.
 */
export class FakePush implements PushPort {
  readonly configured = true;
  readonly calls: { endpoint: string; message: PushMessage }[] = [];
  /** queued answers per endpoint, used first-in first-out; empty means 'sent' */
  private readonly script = new Map<string, (PushOutcome | 'throw')[]>();
  private defaultOutcome: PushOutcome | 'throw' = { kind: 'sent' };

  /** answers for one endpoint, in order */
  answer(endpoint: string, ...outcomes: (PushOutcome | 'throw')[]): this {
    this.script.set(endpoint, outcomes);
    return this;
  }
  /** answer used when nothing is queued for the endpoint */
  always(outcome: PushOutcome | 'throw'): this {
    this.defaultOutcome = outcome;
    return this;
  }

  send(target: PushTarget, message: PushMessage): Promise<PushOutcome> {
    this.calls.push({ endpoint: target.endpoint, message });
    const queue = this.script.get(target.endpoint);
    const next = queue !== undefined && queue.length > 0 ? queue.shift() : this.defaultOutcome;
    if (next === 'throw') return Promise.reject(new Error('provider exploded'));
    return Promise.resolve(next ?? { kind: 'sent' });
  }

  endpointsCalled(): string[] {
    return this.calls.map((s) => s.endpoint);
  }
}
