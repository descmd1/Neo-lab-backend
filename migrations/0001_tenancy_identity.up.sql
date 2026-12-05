-- 0001 tenancy & identity: currency, business, app_user, device
-- Conventions (all migrations):
--   * every timestamp is timestamptz and stored in UTC (the session timezone is irrelevant to storage);
--   * money is bigint minor units, never numeric/float; the currency is always stored beside it;
--   * every business-owned table carries business_id and is protected by row-level security;
--   * parent tables expose UNIQUE (business_id, id) so children can use composite foreign keys,
--     which makes cross-tenant references impossible at the database level.

-- ---------------------------------------------------------------------------------------------
-- helper functions
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION app_current_business() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.business_id', true), '')::uuid $$;

CREATE FUNCTION set_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

CREATE FUNCTION forbid_business_id_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'business_id is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- Turns on row-level security for a business-owned table. FORCE makes the policy apply even to the
-- table owner (superusers and BYPASSRLS roles still bypass, so the app must not use those).
CREATE FUNCTION enable_tenant_rls(tbl regclass, owner_column text DEFAULT 'business_id')
  RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s USING (%I = app_current_business()) WITH CHECK (%I = app_current_business())',
    tbl, owner_column, owner_column);
END $$;

-- ---------------------------------------------------------------------------------------------
-- currency (global reference data, read-only for the application)
-- ---------------------------------------------------------------------------------------------

CREATE TABLE currency (
  code char(3) PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  minor_unit_exponent smallint NOT NULL CHECK (minor_unit_exponent BETWEEN 0 AND 4),
  name text NOT NULL CHECK (btrim(name) <> '')
);

-- ISO 4217: all five launch currencies have 2 decimal places.
INSERT INTO currency (code, minor_unit_exponent, name) VALUES
  ('NGN', 2, 'Nigerian naira'),
  ('GHS', 2, 'Ghanaian cedi'),
  ('GBP', 2, 'Pound sterling'),
  ('USD', 2, 'US dollar'),
  ('EUR', 2, 'Euro');

-- ---------------------------------------------------------------------------------------------
-- business
-- ---------------------------------------------------------------------------------------------

CREATE TABLE business (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  currency char(3) NOT NULL REFERENCES currency (code),
  -- IANA zone name (validated by trigger below). Used for local-day logic: expiry dates,
  -- "daily" alert de-duplication and weekly report boundaries. Storage stays UTC.
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency)
);

CREATE FUNCTION validate_business_timezone() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.timezone) THEN
    RAISE EXCEPTION 'unknown timezone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER business_validate_timezone BEFORE INSERT OR UPDATE OF timezone ON business
  FOR EACH ROW EXECUTE FUNCTION validate_business_timezone();
CREATE TRIGGER business_set_updated_at BEFORE UPDATE ON business
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE business ENABLE ROW LEVEL SECURITY;
ALTER TABLE business FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON business
  USING (id = app_current_business()) WITH CHECK (id = app_current_business());

-- ---------------------------------------------------------------------------------------------
-- app_user. NOTE: the login identity columns (email/phone) are provisional until decision D-011
-- (auth identity) is closed; any change will be a new migration before real accounts exist.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  role text NOT NULL CHECK (role IN ('owner', 'manager', 'attendant')),
  display_name text NOT NULL CHECK (btrim(display_name) <> '' AND char_length(display_name) <= 200),
  email text CHECK (
    email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1
  ),
  phone text CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  password_hash text NOT NULL CHECK (char_length(password_hash) >= 20),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
  deactivated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  CHECK (email IS NOT NULL OR phone IS NOT NULL),
  CHECK ((status = 'deactivated') = (deactivated_at IS NOT NULL))
);

-- login identities are unique across the whole system
CREATE UNIQUE INDEX app_user_email_key ON app_user (email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX app_user_phone_key ON app_user (phone) WHERE phone IS NOT NULL;
-- exactly one owner per business; ownership cannot be created twice
CREATE UNIQUE INDEX app_user_one_owner_per_business ON app_user (business_id) WHERE role = 'owner';

CREATE TRIGGER app_user_business_immutable BEFORE UPDATE ON app_user
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
CREATE TRIGGER app_user_set_updated_at BEFORE UPDATE ON app_user
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT enable_tenant_rls('app_user');

-- ---------------------------------------------------------------------------------------------
-- device (a browser/phone install that writes events; identifies the origin of each event)
-- ---------------------------------------------------------------------------------------------

CREATE TABLE device (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  user_id uuid NOT NULL,
  label text CHECK (label IS NULL OR (btrim(label) <> '' AND char_length(label) <= 100)),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id)
);
CREATE INDEX device_user_idx ON device (business_id, user_id);

CREATE TRIGGER device_business_immutable BEFORE UPDATE ON device
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('device');
