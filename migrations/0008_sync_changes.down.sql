-- Reverses 0008_sync_changes. Flags of the two kinds added by 0008 are derived review notes (the
-- events they point at are untouched), so they are removed before the old check is restored.
DROP TRIGGER category_rename_touches_products ON category;
DROP FUNCTION touch_products_of_category();

DROP TRIGGER sync_conflict_change_seq ON sync_conflict;
DROP TRIGGER purchase_order_change_seq ON purchase_order;
DROP TRIGGER supplier_change_seq ON supplier;
DROP TRIGGER unit_change_seq ON unit;
DROP TRIGGER product_change_seq ON product;

DROP INDEX sync_conflict_change_idx;
DROP INDEX purchase_order_change_idx;
DROP INDEX supplier_change_idx;
DROP INDEX unit_change_idx;
DROP INDEX product_change_idx;

ALTER TABLE sync_conflict DROP COLUMN change_seq;
ALTER TABLE purchase_order DROP COLUMN change_seq;
ALTER TABLE supplier DROP COLUMN change_seq;
ALTER TABLE unit DROP COLUMN change_seq;
ALTER TABLE product DROP COLUMN change_seq;

DROP FUNCTION assign_change_seq();

DELETE FROM sync_conflict WHERE kind IN ('clock_suspect', 'unit_mismatch');
ALTER TABLE sync_conflict DROP CONSTRAINT sync_conflict_kind_check;
ALTER TABLE sync_conflict ADD CONSTRAINT sync_conflict_kind_check CHECK (kind IN (
  'negative_stock', 'product_deleted', 'out_of_order'
));
