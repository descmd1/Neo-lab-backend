-- Reverses 0009_expired_stock_approval. Developer and recovery use only: this DROPS the recorded
-- approvals (an audit record), and removes the derived 'expired_stock' flags (the sales they point
-- at are untouched), exactly as 0008's down removes its derived flags.
DELETE FROM sync_conflict WHERE kind = 'expired_stock';
ALTER TABLE sync_conflict DROP CONSTRAINT sync_conflict_kind_check;
ALTER TABLE sync_conflict ADD CONSTRAINT sync_conflict_kind_check CHECK (kind IN (
  'negative_stock', 'product_deleted', 'out_of_order', 'clock_suspect', 'unit_mismatch'
));

DROP TABLE expired_stock_approval;
DROP FUNCTION forbid_expired_stock_approval_change();
