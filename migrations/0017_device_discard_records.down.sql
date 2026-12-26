-- Deletes the stored discard details. The audit_log summaries stay.
DROP TABLE device_discard_record;
DROP FUNCTION guard_device_discard_record();
