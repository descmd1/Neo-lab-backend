DROP TABLE mutation_receipt;
DROP TABLE sync_conflict;
DROP TABLE purchase_order;

DROP TRIGGER supplier_set_updated_at ON supplier;
ALTER TABLE supplier DROP COLUMN updated_at;
ALTER TABLE supplier DROP COLUMN note;
ALTER TABLE supplier DROP COLUMN lead_time_days;
ALTER TABLE supplier DROP COLUMN phone;

ALTER TABLE unit DROP COLUMN allow_fraction;
ALTER TABLE unit DROP COLUMN is_default_sale;

ALTER TABLE product DROP COLUMN photo_url;
ALTER TABLE product DROP COLUMN is_favourite;

DROP INDEX stock_event_occurred_idx;
-- refuses (check violation) if sale_void or count events exist: they cannot be expressed in 0002
ALTER TABLE stock_event DROP CONSTRAINT stock_event_type_check;
ALTER TABLE stock_event ADD CONSTRAINT stock_event_type_check CHECK (type IN (
  'stock_in', 'sale', 'adjustment', 'spoilage', 'count_started', 'count_line', 'count_submitted'
));
