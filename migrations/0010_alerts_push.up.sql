-- 0010 alerts and web push (Prompt 7, requirement BE-18, decision D-065, 2026-12-10):
--  * alert: one row per occurrence of a low-stock or near-expiry condition. It is derived from the
--    stock events (never the other way round) and is never deleted; when the condition clears the
--    row is only stamped resolved_at, so the history of alerts stays.
--  * alert_user_state: what each signed-in user did with an alert (read or dismissed). No row = open.
--    State is per user so that an Attendant dismissing an alert never hides it from a Manager.
--  * push_subscription: a browser's Web Push endpoint and keys, owned by one user of one business.
--  * push_notice: the durable "one push per product per business day" record. Its unique key is
--    what stops a repeated or concurrent run from notifying twice, and it survives restarts.
--  * push_delivery / push_delivery_attempt: one delivery per notice and subscription, retried with
--    backoff, with every attempt recorded; permanent failures end in status 'dead'.
--  * alerts_list_businesses(): the single deliberate way for the scheduled worker to learn which
--    businesses exist (ids only), like auth_resolve_login for login.

CREATE TABLE alert (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  kind text NOT NULL CHECK (kind IN ('low_stock', 'near_expiry')),
  product_id uuid NOT NULL,
  -- the batch id of the stock_in event that created the batch (batches are derived, not stored)
  batch_id uuid,
  -- 'low_stock:<product id>' or 'near_expiry:<batch id>': at most one unresolved alert per key
  condition_key text NOT NULL CHECK (char_length(condition_key) BETWEEN 1 AND 100),
  message text NOT NULL CHECK (btrim(message) <> '' AND char_length(message) <= 500),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  resolved_at timestamptz,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  CHECK ((kind = 'near_expiry') = (batch_id IS NOT NULL)),
  CHECK (last_seen_at >= first_seen_at),
  CHECK (resolved_at IS NULL OR resolved_at >= first_seen_at)
);
CREATE UNIQUE INDEX alert_unresolved_key ON alert (business_id, condition_key) WHERE resolved_at IS NULL;
CREATE INDEX alert_product_idx ON alert (business_id, product_id);
SELECT enable_tenant_rls('alert');

CREATE TABLE alert_user_state (
  business_id uuid NOT NULL REFERENCES business (id),
  alert_id uuid NOT NULL,
  user_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('read', 'dismissed')),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (alert_id, user_id),
  FOREIGN KEY (business_id, alert_id) REFERENCES alert (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id)
);
SELECT enable_tenant_rls('alert_user_state');

CREATE TABLE push_subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  user_id uuid NOT NULL,
  -- the push service URL; a bearer secret in practice, so it is never logged or returned
  endpoint text NOT NULL CHECK (endpoint ~ '^https://' AND char_length(endpoint) <= 2048),
  p256dh text NOT NULL CHECK (char_length(p256dh) BETWEEN 1 AND 255),
  auth text NOT NULL CHECK (char_length(auth) BETWEEN 1 AND 255),
  user_agent text CHECK (user_agent IS NULL OR char_length(user_agent) <= 300),
  created_at timestamptz NOT NULL,
  last_registered_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('user', 'gone')),
  UNIQUE (business_id, id),
  -- registering the same endpoint again updates this row (idempotent), it never adds a second
  UNIQUE (business_id, endpoint),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX push_subscription_user_idx ON push_subscription (business_id, user_id);
SELECT enable_tenant_rls('push_subscription');

CREATE TABLE push_notice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  product_id uuid NOT NULL,
  -- the business-timezone calendar day the push counts against (D-014)
  local_day date NOT NULL,
  -- the alert condition keys that were active when the notice was made
  reasons jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array'),
  title text NOT NULL CHECK (btrim(title) <> '' AND char_length(title) <= 120),
  body text NOT NULL CHECK (btrim(body) <> '' AND char_length(body) <= 500),
  created_at timestamptz NOT NULL,
  UNIQUE (business_id, id),
  -- the deduplication key: one notice, so one push per subscription, per product per day
  UNIQUE (business_id, product_id, local_day),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id)
);
SELECT enable_tenant_rls('push_notice');

CREATE TABLE push_delivery (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  notice_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'dead', 'skipped')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL,
  -- a worker that claimed this delivery owns it until this time; a crashed worker's claim expires
  locked_until timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 200),
  sent_at timestamptz,
  created_at timestamptz NOT NULL,
  UNIQUE (business_id, id),
  UNIQUE (notice_id, subscription_id),
  FOREIGN KEY (business_id, notice_id) REFERENCES push_notice (business_id, id),
  FOREIGN KEY (business_id, subscription_id) REFERENCES push_subscription (business_id, id),
  CHECK ((status = 'sent') = (sent_at IS NOT NULL))
);
CREATE INDEX push_delivery_due_idx ON push_delivery (business_id, next_attempt_at)
  WHERE status IN ('pending', 'sending');
SELECT enable_tenant_rls('push_delivery');

CREATE TABLE push_delivery_attempt (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  delivery_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no >= 1),
  attempted_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('sent', 'retry', 'gone', 'permanent')),
  status_code integer CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599),
  -- a short fixed class such as 'timeout' or 'http_500'; never a URL, key or response body
  error_class text CHECK (error_class IS NULL OR char_length(error_class) <= 64),
  FOREIGN KEY (business_id, delivery_id) REFERENCES push_delivery (business_id, id),
  UNIQUE (delivery_id, attempt_no)
);
SELECT enable_tenant_rls('push_delivery_attempt');

CREATE FUNCTION alerts_list_businesses() RETURNS TABLE (business_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT b.id FROM public.business b ORDER BY b.id
$$;
-- EXECUTE is granted to the runtime role by `grantRuntimeRole` (migrations never name roles).
REVOKE ALL ON FUNCTION alerts_list_businesses() FROM PUBLIC;
