-- 0009 count review (DEF-028, D-067). A count an Attendant (or anyone) sends for review is stored here
-- until an Owner or Manager of the same business confirms it (which posts one `count` stock event per
-- line) or returns it with a reason (no stock change). Nothing is deleted, and nothing changes after
-- a decision.
--
--  * count_review: one row per count sent for review. The id is the phone's count id, unique per
--    business. The counter is the signed-in person who sent it (the API takes it from the session).
--  * count_review_line: one row per counted product, written once with the review, never changed.
--  * Duplicate stock postings are impossible at the database level: confirmation events have
--    deterministic ids (stock_event already has UNIQUE (business_id, client_event_id) and
--    (business_id, id)), and a partial unique index allows one count event per review and product.
--  * Counting time (count_review_line.counted_at, also the events' occurred_at), sending time
--    (submitted_at) and confirmation time (confirmed_at, server clock) are kept separately.

-- ---------------------------------------------------------------------------------------------
-- count_review
-- ---------------------------------------------------------------------------------------------

CREATE TABLE count_review (
  id uuid NOT NULL,
  business_id uuid NOT NULL REFERENCES business (id),
  counted_by_user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('full', 'partial')),
  label text CHECK (label IS NULL OR char_length(label) <= 200),
  started_at timestamptz NOT NULL,
  submitted_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_confirmation'
    CHECK (status IN ('awaiting_confirmation', 'confirmed', 'returned')),
  confirmed_by_user_id uuid,
  confirmed_at timestamptz,
  event_ids uuid[],
  returned_by_user_id uuid,
  returned_at timestamptz,
  return_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, counted_by_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, confirmed_by_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, returned_by_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES device (business_id, id),
  CHECK (started_at <= submitted_at),
  -- the decision fields are set exactly when the status says so
  CHECK (
    (status = 'confirmed') = (
      confirmed_by_user_id IS NOT NULL AND confirmed_at IS NOT NULL
      AND event_ids IS NOT NULL AND cardinality(event_ids) > 0
    )
  ),
  CHECK (status = 'confirmed' OR (confirmed_by_user_id IS NULL AND confirmed_at IS NULL AND event_ids IS NULL)),
  CHECK (
    (status = 'returned') = (
      returned_by_user_id IS NOT NULL AND returned_at IS NOT NULL AND return_reason IS NOT NULL
    )
  ),
  CHECK (status = 'returned' OR (returned_by_user_id IS NULL AND returned_at IS NULL AND return_reason IS NULL)),
  CHECK (return_reason IS NULL OR (btrim(return_reason) <> '' AND char_length(return_reason) <= 500))
);
CREATE INDEX count_review_status_idx ON count_review (business_id, status, submitted_at);
CREATE INDEX count_review_counter_idx ON count_review (business_id, counted_by_user_id);
CREATE TRIGGER count_review_business_immutable BEFORE UPDATE ON count_review
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('count_review');

-- Only one change is ever allowed: awaiting_confirmation -> confirmed or returned, touching nothing
-- but the decision fields. A decided review never changes again. Reviews are never deleted.
CREATE FUNCTION guard_count_review_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'count reviews are never deleted' USING ERRCODE = 'AF001';
  END IF;
  IF OLD.status <> 'awaiting_confirmation' THEN
    RAISE EXCEPTION 'a decided count review cannot change' USING ERRCODE = 'AF001';
  END IF;
  IF NEW.status NOT IN ('confirmed', 'returned')
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.counted_by_user_id IS DISTINCT FROM OLD.counted_by_user_id
    OR NEW.device_id IS DISTINCT FROM OLD.device_id
    OR NEW.scope IS DISTINCT FROM OLD.scope
    OR NEW.label IS DISTINCT FROM OLD.label
    OR NEW.started_at IS DISTINCT FROM OLD.started_at
    OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'only the confirm or return decision can be recorded' USING ERRCODE = 'AF001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER count_review_guard_update_delete BEFORE UPDATE OR DELETE ON count_review
  FOR EACH ROW EXECUTE FUNCTION guard_count_review_change();
CREATE TRIGGER count_review_no_truncate BEFORE TRUNCATE ON count_review
  FOR EACH STATEMENT EXECUTE FUNCTION guard_count_review_change();

-- ---------------------------------------------------------------------------------------------
-- count_review_line
-- ---------------------------------------------------------------------------------------------

CREATE TABLE count_review_line (
  business_id uuid NOT NULL REFERENCES business (id),
  count_review_id uuid NOT NULL,
  product_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  counted_qty numeric(20, 6) NOT NULL CHECK (counted_qty >= 0),
  counted_base numeric(20, 6) NOT NULL CHECK (counted_base >= 0),
  -- what the counter's phone expected; informational (the server replays its own expected stock)
  expected_base numeric(20, 6) NOT NULL,
  counted_at timestamptz NOT NULL,
  PRIMARY KEY (business_id, count_review_id, product_id),
  FOREIGN KEY (business_id, count_review_id) REFERENCES count_review (business_id, id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  FOREIGN KEY (business_id, unit_id) REFERENCES unit (business_id, id)
);
SELECT enable_tenant_rls('count_review_line');

-- Lines are written once, with their review while it awaits confirmation, and never changed.
CREATE FUNCTION guard_count_review_line() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'count review lines are append-only' USING ERRCODE = 'AF001';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM count_review r
    WHERE r.business_id = NEW.business_id AND r.id = NEW.count_review_id
      AND r.status = 'awaiting_confirmation'
  ) THEN
    RAISE EXCEPTION 'lines can only be added to a count review awaiting confirmation' USING ERRCODE = 'AF001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER count_review_line_guard BEFORE INSERT OR UPDATE OR DELETE ON count_review_line
  FOR EACH ROW EXECUTE FUNCTION guard_count_review_line();
CREATE TRIGGER count_review_line_no_truncate BEFORE TRUNCATE ON count_review_line
  FOR EACH STATEMENT EXECUTE FUNCTION guard_count_review_line();

-- ---------------------------------------------------------------------------------------------
-- stock_event: at most one count event per review and product (second guard behind the
-- deterministic event ids; only the server writes countReviewId)
-- ---------------------------------------------------------------------------------------------

CREATE UNIQUE INDEX stock_event_one_count_per_review_line
  ON stock_event (business_id, (payload ->> 'countReviewId'), product_id)
  WHERE type = 'count' AND payload ? 'countReviewId';
