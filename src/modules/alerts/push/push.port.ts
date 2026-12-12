/**
 * Provider-independent web push (D-017, D-065). The alerts code only knows this port; a real
 * provider (standard Web Push with VAPID keys, or FCM) is an adapter that implements it. No real
 * adapter is shipped yet: it needs a VAPID key pair (or a Firebase project) that nobody has
 * provided. Until then the application uses DisabledPush, which reports `configured: false`, and no
 * push is planned or sent. The port never pretends a message was delivered.
 */
export const PUSH_PORT = Symbol('PUSH_PORT');

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** groups notifications on the device; one per product */
  tag: string;
}

export type PushOutcome =
  | { kind: 'sent' }
  /** temporary: try again later (timeout, 429, 5xx, network) */
  | { kind: 'retry'; errorClass: string; statusCode?: number }
  /** the subscription no longer exists (404, 410): revoke it, never retry */
  | { kind: 'gone'; errorClass: string; statusCode?: number }
  /** will never work as sent (bad request, unauthorised, payload too large): stop */
  | { kind: 'permanent'; errorClass: string; statusCode?: number };

export interface PushPort {
  /** false means no provider is set up: nothing is planned and nothing is sent */
  readonly configured: boolean;
  /**
   * Sends one message. Must resolve with an outcome rather than throw for provider answers. It
   * should stop when `signal` aborts; the caller also enforces the timeout on its own.
   */
  send(target: PushTarget, message: PushMessage, signal: AbortSignal): Promise<PushOutcome>;
}

/** The port used when no provider is configured. Sending through it is a programming error. */
export class DisabledPush implements PushPort {
  readonly configured = false;
  send(): Promise<PushOutcome> {
    return Promise.reject(new Error('push provider is not configured'));
  }
}

/** How a push service's HTTP status is classified (RFC 8030 / 8292 semantics). */
export function classifyPushStatus(status: number): PushOutcome {
  if (status >= 200 && status < 300) return { kind: 'sent' };
  const errorClass = `http_${status}`;
  if (status === 404 || status === 410) return { kind: 'gone', errorClass, statusCode: status };
  if (status === 408 || status === 429 || status >= 500) {
    return { kind: 'retry', errorClass, statusCode: status };
  }
  return { kind: 'permanent', errorClass, statusCode: status };
}

/** Attempts before a delivery that keeps failing temporarily is given up on (status 'dead'). */
export const MAX_DELIVERY_ATTEMPTS = 5;

const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000] as const;

/** Wait before the next try after `attemptsMade` failed tries (1 = the first failure). */
export function retryDelayMs(attemptsMade: number): number {
  const i = Math.min(Math.max(attemptsMade, 1), BACKOFF_MS.length) - 1;
  return BACKOFF_MS[i] as number;
}

/**
 * Sends with a hard timeout. A provider that hangs, throws or answers late becomes a temporary
 * failure; it can never block the worker or crash it. Provider error text is never kept, only a
 * fixed class.
 */
export async function sendWithTimeout(
  port: PushPort,
  target: PushTarget,
  message: PushMessage,
  timeoutMs: number,
): Promise<PushOutcome> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<PushOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ kind: 'retry', errorClass: 'timeout' });
    }, timeoutMs);
  });
  const call = port.send(target, message, controller.signal).catch((): PushOutcome => ({
    kind: 'retry',
    errorClass: 'provider_error',
  }));
  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Rejects endpoints the server must never call: not https, or a local or private address. */
export function isAcceptablePushEndpoint(raw: string): boolean {
  if (raw.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (host.startsWith('[')) return false; // IPv6 literals are not used by push services
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) return false; // a push service is always a name, never an address literal
  return host.includes('.');
}
