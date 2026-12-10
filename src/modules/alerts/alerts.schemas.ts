import { z } from 'zod';
import { isAcceptablePushEndpoint } from './push/push.port.js';

const base64url = z
  .string()
  .min(8)
  .max(255)
  .regex(/^[A-Za-z0-9_-]+={0,2}$/, 'must be base64url');

/** The browser's own PushSubscription.toJSON() shape, plus an optional label. */
export const pushSubscriptionSchema = z
  .object({
    endpoint: z
      .string()
      .max(2048)
      .refine(isAcceptablePushEndpoint, 'must be an https address of a push service'),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: base64url, auth: base64url }).strict(),
    userAgent: z.string().trim().max(300).optional(),
  })
  .strict();

export const alertPatchSchema = z.object({ status: z.enum(['read', 'dismissed']) }).strict();

export const alertListQuerySchema = z
  .object({ includeDismissed: z.enum(['true', 'false']).optional() })
  .strict();
