-- 0020 a discarded-changes record may hold 500 items, not 200 (decision D-087). A busy phone
-- that was offline for a day holds more than 200, and a refused record never reached the server.
-- The 256 KiB limit on the stored items (and the 128 KiB request limit) are unchanged.

ALTER TABLE device_discard_record
  DROP CONSTRAINT device_discard_record_items_check,
  ADD CONSTRAINT device_discard_record_items_check CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 500
    AND octet_length(items::text) <= 262144
  );
