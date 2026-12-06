-- 0005 sync API: what the offline-first PWA contract needs on top of the 0002 foundation.
--
--  * stock_event gains the two event types the PWA records: 'sale_void' (undo a sale) and 'count'
--    (one counted product, which sets on-hand AS OF its time). The PWA sends its own event id; the
--    server stores it as both id and client_event_id, so retries are recognised as duplicates.
--  * product gains is_favourite and photo_url (a compressed JPEG data URL until uploads exist).
--  * unit gains is_default_sale and allow_fraction (Quick Sale behaviour).
--  * supplier gains the P1 fields the PWA already edits (phone, lead time, note, updated_at).
--  * purchase_order, sync_conflict and mutation_receipt are new.

-- ---------------------------------------------------------------------------------------------
-- stock_event: new types
-- ---------------------------------------------------------------------------------------------

ALTER TABLE stock_event DROP CONSTRAINT stock_event_type_check;
ALTER TABLE stock_event ADD CONSTRAINT stock_event_type_check CHECK (type IN (
  'stock_in', 'sale', 'sale_void', 'adjustment', 'spoilage', 'count',
  'count_started', 'count_line', 'count_submitted'
));
-- projection replays events in (occurred_at, id) order
CREATE INDEX stock_event_occurred_idx ON stock_event (business_id, occurred_at, id);

-- ---------------------------------------------------------------------------------------------
-- product / unit
-- ---------------------------------------------------------------------------------------------

ALTER TABLE product ADD COLUMN is_favourite boolean NOT NULL DEFAULT false;
ALTER TABLE product ADD COLUMN photo_url text
  CHECK (photo_url IS NULL OR char_length(photo_url) <= 400000);

ALTER TABLE unit ADD COLUMN is_default_sale boolean NOT NULL DEFAULT false;
ALTER TABLE unit ADD COLUMN allow_fraction boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------------------------
-- supplier (P1 fields)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE supplier ADD COLUMN phone text CHECK (phone IS NULL OR char_length(phone) <= 40);
ALTER TABLE supplier ADD COLUMN lead_time_days integer NOT NULL DEFAULT 0
  CHECK (lead_time_days >= 0 AND lead_time_days <= 365);
ALTER TABLE supplier ADD COLUMN note text CHECK (note IS NULL OR char_length(note) <= 1000);
ALTER TABLE supplier ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER supplier_set_updated_at BEFORE UPDATE ON supplier
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------------------------
-- purchase_order (P1): lines are kept as a JSON array, exactly as the PWA sends them
-- ---------------------------------------------------------------------------------------------

CREATE TABLE purchase_order (
  id uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES business (id),
  supplier_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'sent', 'received', 'cancelled')),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  expected_at date,
  received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, supplier_id) REFERENCES supplier (business_id, id)
);
CREATE TRIGGER purchase_order_business_immutable BEFORE UPDATE ON purchase_order
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
CREATE TRIGGER purchase_order_set_updated_at BEFORE UPDATE ON purchase_order
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT enable_tenant_rls('purchase_order');

-- ---------------------------------------------------------------------------------------------
-- sync_conflict (BE-13): oversells and events for deleted products, flagged and never overwritten
-- ---------------------------------------------------------------------------------------------

CREATE TABLE sync_conflict (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  kind text NOT NULL CHECK (kind IN ('negative_stock', 'product_deleted', 'out_of_order')),
  product_id uuid NOT NULL,
  event_id uuid,
  message text NOT NULL CHECK (char_length(message) <= 1000),
  detected_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution text CHECK (resolution IS NULL OR resolution IN ('accepted', 'adjusted', 'voided')),
  resolved_by_user_id uuid,
  resolved_at timestamptz,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL))
);
CREATE UNIQUE INDEX sync_conflict_event_kind_key ON sync_conflict (business_id, event_id, kind)
  WHERE event_id IS NOT NULL;
CREATE INDEX sync_conflict_status_idx ON sync_conflict (business_id, status);
CREATE TRIGGER sync_conflict_business_immutable BEFORE UPDATE ON sync_conflict
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('sync_conflict');

-- ---------------------------------------------------------------------------------------------
-- mutation_receipt: Idempotency-Key of every applied catalogue/supplier/PO change
-- ---------------------------------------------------------------------------------------------

CREATE TABLE mutation_receipt (
  business_id uuid NOT NULL REFERENCES business (id),
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 100),
  kind text NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, idempotency_key)
);
SELECT enable_tenant_rls('mutation_receipt');
