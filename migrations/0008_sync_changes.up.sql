-- 0008 sync changes (Prompt 5, 2026-12-06):
--  * sync_conflict gets two more flag kinds that decision D-002 already calls for: 'clock_suspect'
--    (an event time far in the future) and 'unit_mismatch' (an event whose unit does not belong to
--    the product, or whose base quantity does not match quantity x factor). Flags never change an
--    event; they only ask a person to look.
--  * every row a device downloads (product, unit, supplier, purchase_order, sync_conflict) gets a
--    change_seq taken from sync_state.last_change_seq while the per-business row is locked
--    (decision D-003). GET /sync/pull?since=<change cursor> returns only rows above the cursor.
--    A row written without a business context (never the application) keeps change_seq 0.

ALTER TABLE sync_conflict DROP CONSTRAINT sync_conflict_kind_check;
ALTER TABLE sync_conflict ADD CONSTRAINT sync_conflict_kind_check CHECK (kind IN (
  'negative_stock', 'product_deleted', 'out_of_order', 'clock_suspect', 'unit_mismatch'
));

CREATE FUNCTION assign_change_seq() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  next_seq bigint;
BEGIN
  UPDATE sync_state SET last_change_seq = last_change_seq + 1
   WHERE business_id = NEW.business_id
  RETURNING last_change_seq INTO next_seq;
  IF FOUND THEN
    NEW.change_seq := next_seq;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE product ADD COLUMN change_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE unit ADD COLUMN change_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE supplier ADD COLUMN change_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE purchase_order ADD COLUMN change_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE sync_conflict ADD COLUMN change_seq bigint NOT NULL DEFAULT 0;

CREATE INDEX product_change_idx ON product (business_id, change_seq);
CREATE INDEX unit_change_idx ON unit (business_id, change_seq);
CREATE INDEX supplier_change_idx ON supplier (business_id, change_seq);
CREATE INDEX purchase_order_change_idx ON purchase_order (business_id, change_seq);
CREATE INDEX sync_conflict_change_idx ON sync_conflict (business_id, change_seq);

CREATE TRIGGER product_change_seq BEFORE INSERT OR UPDATE ON product
  FOR EACH ROW EXECUTE FUNCTION assign_change_seq();
CREATE TRIGGER unit_change_seq BEFORE INSERT OR UPDATE ON unit
  FOR EACH ROW EXECUTE FUNCTION assign_change_seq();
CREATE TRIGGER supplier_change_seq BEFORE INSERT OR UPDATE ON supplier
  FOR EACH ROW EXECUTE FUNCTION assign_change_seq();
CREATE TRIGGER purchase_order_change_seq BEFORE INSERT OR UPDATE ON purchase_order
  FOR EACH ROW EXECUTE FUNCTION assign_change_seq();
CREATE TRIGGER sync_conflict_change_seq BEFORE INSERT OR UPDATE ON sync_conflict
  FOR EACH ROW EXECUTE FUNCTION assign_change_seq();

-- a product shows its category's name, so renaming a category changes those products for devices
CREATE FUNCTION touch_products_of_category() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name THEN
    UPDATE product SET name = name WHERE business_id = NEW.business_id AND category_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER category_rename_touches_products AFTER UPDATE OF name ON category
  FOR EACH ROW EXECUTE FUNCTION touch_products_of_category();
