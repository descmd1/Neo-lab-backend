-- 0009 expired stock approval (Prompt 6 correction, decision D-063, 2026-12-07):
--  * a sale may only be allocated from an expired batch after an Owner or Manager has approved that
--    batch. The approval is a row here, written by the authenticated approval route; it is never
--    part of a stock event, so a device cannot supply it. The batch's expiry date is copied, not
--    changed.
--  * sync_conflict gets one more flag kind, 'expired_stock': a sale that could only be covered by
--    expired stock that has not been approved (the sale itself is stored as sent).
--  * the table is append-only for the application role (see grantRuntimeRole) and by trigger.

ALTER TABLE sync_conflict DROP CONSTRAINT sync_conflict_kind_check;
ALTER TABLE sync_conflict ADD CONSTRAINT sync_conflict_kind_check CHECK (kind IN (
  'negative_stock', 'product_deleted', 'out_of_order', 'clock_suspect', 'unit_mismatch',
  'expired_stock'
));

CREATE TABLE expired_stock_approval (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  product_id uuid NOT NULL,
  -- the batch id of the stock_in event that created the batch (batches are derived, not stored)
  batch_id uuid NOT NULL,
  -- copied from the delivery, for the audit trail; the delivery itself is never changed
  expiry_date date NOT NULL,
  -- what the server replayed as left in the batch when it was approved
  qty_remaining_base numeric(20, 6) NOT NULL CHECK (qty_remaining_base >= 0),
  note text CHECK (note IS NULL OR (btrim(note) <> '' AND char_length(note) <= 500)),
  approved_by_user_id uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  -- one approval per batch
  UNIQUE (business_id, batch_id),
  FOREIGN KEY (business_id, product_id) REFERENCES product (business_id, id),
  FOREIGN KEY (business_id, approved_by_user_id) REFERENCES app_user (business_id, id)
);
CREATE INDEX expired_stock_approval_product_idx ON expired_stock_approval (business_id, product_id);

CREATE FUNCTION forbid_expired_stock_approval_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'expired stock approvals are append-only' USING ERRCODE = 'AF001';
END $$;
CREATE TRIGGER expired_stock_approval_no_update_delete BEFORE UPDATE OR DELETE ON expired_stock_approval
  FOR EACH ROW EXECUTE FUNCTION forbid_expired_stock_approval_change();
CREATE TRIGGER expired_stock_approval_no_truncate BEFORE TRUNCATE ON expired_stock_approval
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_expired_stock_approval_change();
SELECT enable_tenant_rls('expired_stock_approval');
