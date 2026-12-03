-- 0002 catalogue & inventory foundation: category, product, unit, supplier, stock_event,
-- sync_state, batch, count_session, count_line.
--
-- Date semantics: batch.expiry_date is a calendar DATE with no time and no zone. It is read in the
-- owning business timezone (business.timezone): a batch is usable through the whole local day of
-- expiry_date and counts as expired from 00:00 local time on the following day. All instants
-- (created_at, occurred_at, received_at ...) are timestamptz, stored in UTC.
--
-- Quantities are numeric(20,6) in the product base unit. Money is bigint minor units.

-- ---------------------------------------------------------------------------------------------
-- category
-- ---------------------------------------------------------------------------------------------

CREATE TABLE category (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX category_name_key ON category (business_id, lower(name));
CREATE TRIGGER category_business_immutable BEFORE UPDATE ON category
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('category');

-- ---------------------------------------------------------------------------------------------
-- product (archive = tombstone, see decision D-015; rows with events are never hard-deleted)
-- ---------------------------------------------------------------------------------------------

CREATE TABLE product (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  category_id uuid,
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  sku text CHECK (sku IS NULL OR (sku = btrim(sku) AND char_length(sku) BETWEEN 1 AND 64)),
  barcode text CHECK (barcode IS NULL OR (barcode = btrim(barcode) AND char_length(barcode) BETWEEN 1 AND 64)),
  -- alert threshold in the product base unit
  reorder_level numeric(20, 6) CHECK (reorder_level IS NULL OR reorder_level >= 0),
  photo_key text CHECK (photo_key IS NULL OR char_length(photo_key) <= 512),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, category_id) REFERENCES category (business_id, id)
);
CREATE UNIQUE INDEX product_sku_key ON product (business_id, sku) WHERE sku IS NOT NULL;
CREATE UNIQUE INDEX product_barcode_key ON product (business_id, barcode) WHERE barcode IS NOT NULL;
CREATE INDEX product_category_idx ON product (business_id, category_id);
CREATE INDEX product_active_name_idx ON product (business_id, lower(name)) WHERE archived_at IS NULL;
CREATE TRIGGER product_business_immutable BEFORE UPDATE ON product
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
CREATE TRIGGER product_set_updated_at BEFORE UPDATE ON product
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT enable_tenant_rls('product');

-- ---------------------------------------------------------------------------------------------
-- unit: product-specific conversion factor (decision D-004). There is no global unit table; the
-- label is free text and "cup" of one product has no relation to "cup" of another.
-- factor = how many BASE units one of this unit equals. The base unit has factor exactly 1.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE unit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  product_id uuid NOT NULL,
  label text NOT NULL CHECK (label = btrim(label) AND char_length(label) BETWEEN 1 AND 50),
  factor numeric(20, 6) NOT NULL CHECK (factor > 0),
  is_base boolean NOT NULL DEFAULT false,
  -- optional default selling price per ONE of this unit, in business currency minor units
  default_price_minor bigint CHECK (default_price_minor IS NULL OR default_price_minor >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  CHECK (NOT is_base OR factor = 1)
);
-- a unit row is never edited in place once events reference it; changes create a new row and
-- deactivate the old one, so label uniqueness only applies to active rows
CREATE UNIQUE INDEX unit_active_label_key ON unit (product_id, lower(label)) WHERE active;
-- at most one active base unit per product (the application creates it with the product)
CREATE UNIQUE INDEX unit_one_active_base_key ON unit (product_id) WHERE is_base AND active;
CREATE INDEX unit_product_idx ON unit (business_id, product_id);
CREATE TRIGGER unit_business_immutable BEFORE UPDATE ON unit
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('unit');

-- ---------------------------------------------------------------------------------------------
-- supplier: minimal (decision D-007). Only what stock-in needs. No update/archive until P1.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE supplier (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  name text NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX supplier_name_key ON supplier (business_id, lower(name));
CREATE TRIGGER supplier_business_immutable BEFORE UPDATE ON supplier
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('supplier');

-- ---------------------------------------------------------------------------------------------
-- sync_state: one row per business holding the per-business sequence counters (decision D-003).
-- Ingest takes a row lock here to allocate seq values, which serializes writers per business.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE sync_state (
  business_id uuid PRIMARY KEY REFERENCES business (id),
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  last_change_seq bigint NOT NULL DEFAULT 0 CHECK (last_change_seq >= 0)
);
SELECT enable_tenant_rls('sync_state');

CREATE FUNCTION create_sync_state() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sync_state (business_id) VALUES (NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER business_create_sync_state AFTER INSERT ON business
  FOR EACH ROW EXECUTE FUNCTION create_sync_state();

-- businesses created under migration 0001 get their counter row (the table owner is exempt from
-- RLS only while FORCE is off, so it is switched off for this one statement)
ALTER TABLE sync_state NO FORCE ROW LEVEL SECURITY;
ALTER TABLE business NO FORCE ROW LEVEL SECURITY;
INSERT INTO sync_state (business_id) SELECT id FROM business;
ALTER TABLE business FORCE ROW LEVEL SECURITY;
ALTER TABLE sync_state FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- stock_event: append-only (decision D-002). The application role has no UPDATE/DELETE/TRUNCATE
-- privilege, and these triggers stop everyone else, including the table owner.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE stock_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  -- idempotency key supplied by the client device
  client_event_id uuid NOT NULL,
  device_id uuid NOT NULL,
  user_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN (
    'stock_in', 'sale', 'adjustment', 'spoilage', 'count_started', 'count_line', 'count_submitted'
  )),
  schema_version smallint NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  product_id uuid,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  -- client reported instant: untrusted, never used for ordering
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  -- server-assigned canonical order within the business
  seq bigint NOT NULL CHECK (seq > 0),
  -- compensating events point at the event they correct
  reverses_event_id uuid,
  UNIQUE (business_id, client_event_id),
  UNIQUE (business_id, seq),
  UNIQUE (business_id, id),
  UNIQUE (business_id, id, type, product_id),
  FOREIGN KEY (business_id, device_id) REFERENCES device (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  FOREIGN KEY (business_id, reverses_event_id) REFERENCES stock_event (business_id, id),
  CHECK (type IN ('count_started', 'count_submitted') OR product_id IS NOT NULL)
);
CREATE INDEX stock_event_product_idx ON stock_event (business_id, product_id, seq);
CREATE INDEX stock_event_device_idx ON stock_event (business_id, device_id);
CREATE INDEX stock_event_user_idx ON stock_event (business_id, user_id);
SELECT enable_tenant_rls('stock_event');

CREATE FUNCTION forbid_stock_event_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stock events are append-only' USING ERRCODE = 'AF001';
END $$;
CREATE TRIGGER stock_event_no_update_delete BEFORE UPDATE OR DELETE ON stock_event
  FOR EACH ROW EXECUTE FUNCTION forbid_stock_event_change();
CREATE TRIGGER stock_event_no_truncate BEFORE TRUNCATE ON stock_event
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_stock_event_change();

-- ---------------------------------------------------------------------------------------------
-- batch: one delivery of a product (created by a stock_in event). Remaining quantity is a
-- derived projection (BE-11), never stored here.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  product_id uuid NOT NULL,
  supplier_id uuid,
  stock_in_event_id uuid NOT NULL,
  stock_in_event_type text NOT NULL DEFAULT 'stock_in' CHECK (stock_in_event_type = 'stock_in'),
  received_qty numeric(20, 6) NOT NULL CHECK (received_qty > 0),
  -- total paid for the whole received quantity, in minor units of `currency`
  total_cost_minor bigint NOT NULL CHECK (total_cost_minor >= 0),
  currency char(3) NOT NULL,
  expiry_date date,
  received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  UNIQUE (business_id, stock_in_event_id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  FOREIGN KEY (business_id, supplier_id) REFERENCES supplier (business_id, id),
  -- the event must be a stock_in event for the same product, in the same business
  FOREIGN KEY (business_id, stock_in_event_id, stock_in_event_type, product_id)
    REFERENCES stock_event (business_id, id, type, product_id),
  -- the batch currency must equal the business currency
  FOREIGN KEY (business_id, currency) REFERENCES business (id, currency)
);
-- FEFO lookup: earliest expiry first, undated last
CREATE INDEX batch_fefo_idx ON batch (business_id, product_id, expiry_date NULLS LAST, received_at, id);
CREATE INDEX batch_supplier_idx ON batch (business_id, supplier_id) WHERE supplier_id IS NOT NULL;
CREATE TRIGGER batch_business_immutable BEFORE UPDATE ON batch
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('batch');

-- business currency may not change once money or stock history exists
CREATE FUNCTION forbid_currency_change_with_history() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.currency IS DISTINCT FROM OLD.currency
     AND (EXISTS (SELECT 1 FROM stock_event WHERE business_id = OLD.id)
          OR EXISTS (SELECT 1 FROM batch WHERE business_id = OLD.id)) THEN
    RAISE EXCEPTION 'currency cannot change once stock history exists' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER business_currency_immutable BEFORE UPDATE OF currency ON business
  FOR EACH ROW EXECUTE FUNCTION forbid_currency_change_with_history();

-- ---------------------------------------------------------------------------------------------
-- stock count
-- ---------------------------------------------------------------------------------------------

CREATE TABLE count_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  scope text NOT NULL CHECK (scope IN ('full', 'partial')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'cancelled')),
  started_by_user_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, started_by_user_id) REFERENCES app_user (business_id, id),
  CHECK ((status = 'submitted') = (submitted_at IS NOT NULL)),
  CHECK (submitted_at IS NULL OR submitted_at >= started_at)
);
CREATE INDEX count_session_status_idx ON count_session (business_id, status, started_at);
CREATE TRIGGER count_session_business_immutable BEFORE UPDATE ON count_session
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('count_session');

CREATE TABLE count_line (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  count_session_id uuid NOT NULL,
  product_id uuid NOT NULL,
  counted_qty numeric(20, 6) NOT NULL CHECK (counted_qty >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (count_session_id, product_id),
  FOREIGN KEY (business_id, count_session_id) REFERENCES count_session (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id)
);
CREATE INDEX count_line_product_idx ON count_line (business_id, product_id);
CREATE TRIGGER count_line_business_immutable BEFORE UPDATE ON count_line
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('count_line');
