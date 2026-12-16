-- 0015_operator_credential_reset (D-072: resetting an operator's dashboard credentials needs two operators)
--
-- Adds a third kind of two-person request, `credential_reset`, to operator_request. The mechanism is the same
-- one that protects Owner recovery and adding an operator (D-043, D-045):
--   * one operator REQUESTS (signed with their Ed25519 key), a DIFFERENT active operator APPROVES (signed);
--     the database refuses an approval by the requester (CHECK) and requires both to be active (trigger);
--   * approval does not hand anyone a password. It opens a one-time, 24-hour CLAIM that only the TARGET
--     operator can use, with their own key. The temporary password is printed once on the target's own
--     terminal, so neither the requester nor the approver ever sees it.
--
-- operator_credential_reset records the approved, claimable reset. A claim is a single atomic UPDATE of
-- claimed_at, so a reset cannot be claimed twice (replay), and rows are never edited or deleted otherwise.

ALTER TABLE operator_request ADD COLUMN target_operator_id uuid REFERENCES operator_account (id);

ALTER TABLE operator_request DROP CONSTRAINT operator_request_kind_check;
ALTER TABLE operator_request ADD CONSTRAINT operator_request_kind_check
  CHECK (kind IN ('owner_recovery', 'add_operator', 'credential_reset'));

-- the per-kind shape of a request (was operator_request_check1 in 0006), now with the third kind
ALTER TABLE operator_request DROP CONSTRAINT operator_request_check1;
ALTER TABLE operator_request ADD CONSTRAINT operator_request_shape CHECK (
  (kind = 'owner_recovery' AND business_id IS NOT NULL AND owner_user_id IS NOT NULL
     AND owner_email IS NOT NULL AND verification_channel IS NOT NULL
     AND new_handle IS NULL AND new_display_name IS NULL AND new_public_key IS NULL AND new_fingerprint IS NULL
     AND target_operator_id IS NULL)
  OR
  (kind = 'add_operator' AND business_id IS NULL AND owner_user_id IS NULL
     AND owner_email IS NULL AND verification_channel IS NULL
     AND new_handle IS NOT NULL AND new_display_name IS NOT NULL
     AND new_public_key IS NOT NULL AND new_fingerprint IS NOT NULL
     AND target_operator_id IS NULL)
  OR
  (kind = 'credential_reset' AND business_id IS NULL AND owner_user_id IS NULL AND owner_email IS NULL
     AND verification_channel IS NOT NULL
     AND new_handle IS NULL AND new_display_name IS NULL AND new_public_key IS NULL AND new_fingerprint IS NULL
     AND target_operator_id IS NOT NULL)
);

CREATE UNIQUE INDEX operator_request_one_pending_credential_reset
  ON operator_request (target_operator_id) WHERE status = 'pending' AND kind = 'credential_reset';

-- the immutability guard of 0006, with the new column added to what can never change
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
     OR NEW.target_operator_id IS DISTINCT FROM OLD.target_operator_id
     OR NEW.requester_payload IS DISTINCT FROM OLD.requester_payload
     OR NEW.requester_signature IS DISTINCT FROM OLD.requester_signature THEN
    RAISE EXCEPTION 'what was requested cannot be changed' USING ERRCODE = 'AF002';
  END IF;
  -- both people must be active operators at the moment of the decision
  IF NEW.status <> 'pending' AND NEW.status <> 'cancelled' THEN
    IF (SELECT count(*) FROM operator_account
         WHERE id IN (NEW.requester_id, NEW.decided_by) AND status = 'active') <> 2 THEN
      RAISE EXCEPTION 'requester and decider must both be active operators' USING ERRCODE = 'AF002';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE operator_credential_reset (
  request_id uuid PRIMARY KEY REFERENCES operator_request (id),
  target_operator_id uuid NOT NULL REFERENCES operator_account (id),
  -- when the second operator approved it
  approved_at timestamptz NOT NULL,
  -- the claim window; after it the reset must be requested and approved again
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  CHECK (expires_at > approved_at),
  CHECK (claimed_at IS NULL OR claimed_at >= approved_at)
);

-- A claimable reset may exist only for a request that really was approved, for that target, by someone other than
-- the requester (the same idea as password_reset_requires_approval for Owner recovery). Written by the signed command
-- in one transaction with the approval, and enforced here so a direct insert cannot invent one.
CREATE FUNCTION operator_credential_reset_requires_approval() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  req operator_request%ROWTYPE;
BEGIN
  SELECT * INTO req FROM operator_request WHERE id = NEW.request_id;
  IF NOT FOUND OR req.kind <> 'credential_reset' OR req.status <> 'approved'
     OR req.decided_by IS NULL OR req.decided_by = req.requester_id
     OR req.target_operator_id IS DISTINCT FROM NEW.target_operator_id THEN
    RAISE EXCEPTION 'a credential reset needs an approved two-person request for this operator'
      USING ERRCODE = 'AF002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER operator_credential_reset_requires_approval BEFORE INSERT ON operator_credential_reset
  FOR EACH ROW EXECUTE FUNCTION operator_credential_reset_requires_approval();

CREATE FUNCTION operator_credential_reset_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'credential resets cannot be deleted' USING ERRCODE = 'AF002';
  END IF;
  IF OLD.claimed_at IS NOT NULL THEN
    RAISE EXCEPTION 'a claimed credential reset cannot change' USING ERRCODE = 'AF002';
  END IF;
  IF NEW.request_id IS DISTINCT FROM OLD.request_id
     OR NEW.target_operator_id IS DISTINCT FROM OLD.target_operator_id
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'only the claim of a credential reset may change' USING ERRCODE = 'AF002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER operator_credential_reset_no_edit BEFORE UPDATE OR DELETE ON operator_credential_reset
  FOR EACH ROW EXECUTE FUNCTION operator_credential_reset_guard();
CREATE TRIGGER operator_credential_reset_no_truncate BEFORE TRUNCATE ON operator_credential_reset
  FOR EACH STATEMENT EXECUTE FUNCTION operator_credential_reset_guard();

-- Never reachable from the application: RLS on with no policy, and grantRuntimeRole revokes every privilege.
ALTER TABLE operator_credential_reset ENABLE ROW LEVEL SECURITY;
