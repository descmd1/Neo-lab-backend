export interface paths {
  readonly '/health': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get: operations['HealthController_liveness'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
  readonly '/ready': {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly get: operations['HealthController_ready'];
    readonly put?: never;
    readonly post?: never;
    readonly delete?: never;
    readonly options?: never;
    readonly head?: never;
    readonly patch?: never;
    readonly trace?: never;
  };
}
export type webhooks = Record<string, never>;
export interface components {
  schemas: {
    readonly ErrorDetailDto: {
      /**
       * @description Dotted path of the invalid field.
       * @example items.0.quantity
       */
      readonly field: string;
      /** @example quantity must be a positive number */
      readonly message: string;
      /**
       * @description Machine-readable rule that failed.
       * @example isPositive
       */
      readonly rule: string;
    };
    readonly ErrorResponseDto: {
      /**
       * @description Stable machine-readable error code. Clients branch on this, never on message.
       * @example validation_failed
       * @enum {string}
       */
      readonly code:
        | 'bad_request'
        | 'validation_failed'
        | 'unauthenticated'
        | 'forbidden'
        | 'not_found'
        | 'method_not_allowed'
        | 'conflict'
        | 'immutable_record'
        | 'payload_too_large'
        | 'unsupported_media_type'
        | 'invalid_reference'
        | 'constraint_violation'
        | 'rate_limited'
        | 'internal_error'
        | 'service_unavailable';
      readonly details?: readonly components['schemas']['ErrorDetailDto'][];
      /** @example Some of the information sent is not valid. */
      readonly message: string;
      /**
       * @description Correlation id, also returned in the x-request-id header. Quote it to support.
       * @example 3f1d6a1e-9f0b-4a54-b7a2-0c8c2f6a9d11
       */
      readonly requestId: string;
    };
    readonly LivenessDto: {
      /** @enum {string} */
      readonly status: 'ok';
    };
    readonly ReadinessChecksDto: {
      /** @enum {string} */
      readonly database: 'up' | 'down';
      /** @enum {string} */
      readonly databaseRole: 'ok' | 'unsafe' | 'unknown';
      /** @enum {string} */
      readonly migrations: 'current' | 'pending' | 'unknown';
    };
    readonly ReadinessDto: {
      readonly checks: components['schemas']['ReadinessChecksDto'];
      /** @enum {string} */
      readonly status: 'ok' | 'unavailable';
    };
  };
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
  readonly HealthController_liveness: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description The process is running. Does not touch the database. */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['LivenessDto'];
        };
      };
    };
  };
  readonly HealthController_ready: {
    readonly parameters: {
      readonly query?: never;
      readonly header?: never;
      readonly path?: never;
      readonly cookie?: never;
    };
    readonly requestBody?: never;
    readonly responses: {
      /** @description Database reachable and migrations current. */
      readonly 200: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ReadinessDto'];
        };
      };
      /** @description Unexpected error. */
      readonly 500: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ErrorResponseDto'];
        };
      };
      /** @description Not ready to take traffic. Body lists which check failed; no internal details. */
      readonly 503: {
        headers: {
          readonly [name: string]: unknown;
        };
        content: {
          readonly 'application/json': components['schemas']['ReadinessDto'];
        };
      };
    };
  };
}
