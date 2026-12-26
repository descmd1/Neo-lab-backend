-- 0017 device discard records (D-079): the detail of unsent changes thrown away on a phone.
--
-- The permanent audit_log keeps only a small summary (who, when, which phone, counts). The list of
-- discarded items lives here and is kept for 90 days. This is the pilot retention rule for these
-- records alone; it decides nothing about D-013.
--
-- A row is never changed, and cannot be deleted before it expires. The application's cleanup job
-- deletes expired rows; the audit_log summary is not touched.

CREATE TABLE device_discard_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  record_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  affected_user_id uuid NOT NULL,
  -- the phone of the signed-in session that sent the record, never a value from the request body
  device_id uuid NOT NULL,
  received_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object' AND octet_length(counts::text) <= 2048),
  items jsonb NOT NULL CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 200
    AND octet_length(items::text) <= 262144
  ),
  UNIQUE (business_id, record_id),
  FOREIGN KEY (business_id, actor_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, affected_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES device (business_id, id),
  CHECK (expires_at > received_at AND expires_at <= received_at + interval '91 days')
);
CREATE INDEX device_discard_record_actor_idx
  ON device_discard_record (business_id, actor_user_id, received_at);
CREATE INDEX device_discard_record_device_idx
  ON device_discard_record (business_id, device_id, received_at);
CREATE INDEX device_discard_record_expiry_idx ON device_discard_record (business_id, expires_at);

CREATE FUNCTION guard_device_discard_record() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.expires_at <= now() THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'discard records are kept unchanged until they expire' USING ERRCODE = 'AF001';
END $$;
CREATE TRIGGER device_discard_record_guard BEFORE UPDATE OR DELETE ON device_discard_record
  FOR EACH ROW EXECUTE FUNCTION guard_device_discard_record();
CREATE TRIGGER device_discard_record_no_truncate BEFORE TRUNCATE ON device_discard_record
  FOR EACH STATEMENT EXECUTE FUNCTION guard_device_discard_record();
SELECT enable_tenant_rls('device_discard_record');
