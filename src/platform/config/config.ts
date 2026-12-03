import type { AppConfig, AuthConfig } from './env.schema.js';

/** DI token for the validated, immutable application configuration. */
export const APP_CONFIG = Symbol('APP_CONFIG');
export type { AppConfig, AuthConfig };
