import { randomUUID } from 'node:crypto';
import { auditPayload } from './commands.js';
import { canonicalJson, signText, type OperatorKey } from './keys.js';

/**
 * Reference implementation of the client side of the Platform Operator API signature (the wire
 * contract is documented in src/modules/operator-api/operator-signing.ts). It runs wherever the
 * operator's private key is: the console in the browser re-implements exactly this with WebCrypto;
 * the private key never reaches the server.
 */
export interface SignableRequest {
  method: string;
  /** path plus query string exactly as it will be sent */
  target: string;
  action: string;
  reason: string;
  /** the operation's own fields (see the server for which ones each operation signs) */
  fields: Record<string, unknown>;
}

export function operatorHeaders(
  key: OperatorKey,
  operatorId: string,
  request: SignableRequest,
  at: Date = new Date(),
  nonce: string = randomUUID(),
): Record<string, string> {
  const text = canonicalJson(
    auditPayload(
      { id: operatorId, handle: '', displayName: '' },
      {
        action: request.action,
        reason: request.reason,
        outcome: 'success',
        metadata: { http: `${request.method.toUpperCase()} ${request.target}`, ...request.fields },
      },
      at,
      nonce,
    ),
  );
  return {
    'x-operator-fingerprint': key.fingerprint,
    'x-operator-timestamp': at.toISOString(),
    'x-operator-nonce': nonce,
    'x-operator-signature': signText(key, text),
  };
}
