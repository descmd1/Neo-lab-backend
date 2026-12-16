-- Reverses 0015_operator_credential_reset.
-- Refused when any credential-reset request exists: those rows carry signed history (and are referenced by the
-- signed audit) that must never be deleted, so a database that has used this feature cannot be rolled back past it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM operator_request WHERE kind = 'credential_reset') THEN
    RAISE EXCEPTION 'credential-reset requests exist; their signed history cannot be removed' USING ERRCODE = 'AF002';
  END IF;
END $$;

DROP TABLE operator_credential_reset;
DROP FUNCTION operator_credential_reset_requires_approval();
DROP FUNCTION operator_credential_reset_guard();

DROP INDEX operator_request_one_pending_credential_reset;
ALTER TABLE operator_request DROP CONSTRAINT operator_request_shape;
ALTER TABLE operator_request ADD CONSTRAINT operator_request_check1 CHECK (
  (kind = 'owner_recovery' AND business_id IS NOT NULL AND owner_user_id IS NOT NULL
     AND owner_email IS NOT NULL AND verification_channel IS NOT NULL
     AND new_handle IS NULL AND new_display_name IS NULL AND new_public_key IS NULL AND new_fingerprint IS NULL)
  OR
  (kind = 'add_operator' AND business_id IS NULL AND owner_user_id IS NULL
     AND owner_email IS NULL AND verification_channel IS NULL
     AND new_handle IS NOT NULL AND new_display_name IS NOT NULL
     AND new_public_key IS NOT NULL AND new_fingerprint IS NOT NULL)
);
ALTER TABLE operator_request DROP CONSTRAINT operator_request_kind_check;
ALTER TABLE operator_request ADD CONSTRAINT operator_request_kind_check CHECK (kind IN ('owner_recovery', 'add_operator'));

CREATE OR REPLACE FUNCTION operator_request_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'operator requests cannot be deleted' USING ERRCODE = 'AF002';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a decided operator request cannot change' USING ERRCODE = 'AF002';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.requester_id IS DISTINCT FROM OLD.requester_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id
     OR NEW.owner_email IS DISTINCT FROM OLD.owner_email
     OR NEW.verification_channel IS DISTINCT FROM OLD.verification_channel
     OR NEW.new_handle IS DISTINCT FROM OLD.new_handle
     OR NEW.new_display_name IS DISTINCT FROM OLD.new_display_name
     OR NEW.new_public_key IS DISTINCT FROM OLD.new_public_key
     OR NEW.new_fingerprint IS DISTINCT FROM OLD.new_fingerprint
     OR NEW.requester_payload IS DISTINCT FROM OLD.requester_payload
     OR NEW.requester_signature IS DISTINCT FROM OLD.requester_signature THEN
    RAISE EXCEPTION 'what was requested cannot be changed' USING ERRCODE = 'AF002';
  END IF;
  IF NEW.status <> 'pending' AND NEW.status <> 'cancelled' THEN
    IF (SELECT count(*) FROM operator_account
         WHERE id IN (NEW.requester_id, NEW.decided_by) AND status = 'active') <> 2 THEN
      RAISE EXCEPTION 'requester and decider must both be active operators' USING ERRCODE = 'AF002';
    END IF;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE operator_request DROP COLUMN target_operator_id;
