-- NOT VALID: records already stored with more than 200 items are kept (they expire on their own).
ALTER TABLE device_discard_record
  DROP CONSTRAINT device_discard_record_items_check,
  ADD CONSTRAINT device_discard_record_items_check CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 200
    AND octet_length(items::text) <= 262144
  ) NOT VALID;
