-- 0005_operator_identity (Prompt 3 decisions of 2026-12-06: authenticated two-person Owner recovery,
-- mandatory email binding of registration codes)
--
-- Adds:
--   operator_account : one row per individual operator. Holds a PUBLIC key only; the private key
--                      stays with the person (encrypted, on their own machine). Possessing the
--                      shared database-owner credential does not make anyone an operator.
--   operator_request : a two-person request (recover an Owner, add an operator). Pending until a
--                      DIFFERENT active operator decides it. The database refuses an approval by
--                      the requester.
--   operator_audit   : gains the acting operator ids, the verification channel, the outcome and the
--                      signed payload, so each row can be verified later.
--   password_reset   : an operator-issued code must point at an approved request.
--   registration_invite : the email binding becomes mandatory (database level).

-- ---------------------------------------------------------------------------------------------
-- operator_account
-- ---------------------------------------------------------------------------------------------
CREATE TABLE operator_account (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z][a-z0-9._-]{2,39}$'),
  display_name text NOT NULL CHECK (btrim(display_name) <> '' AND char_length(display_name) <= 100),
  -- Ed25519 public key, base64 of the SubjectPublicKeyInfo DER (60 characters)
  public_key text NOT NULL UNIQUE CHECK (public_key ~ '^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$'),
  -- SHA-256 of the DER public key, lower-case hex: what people compare out of band
  fingerprint text NOT NULL UNIQUE CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL,
  added_via text NOT NULL CHECK (added_via IN ('bootstrap', 'approved_request')),
  add_request_id uuid,
  disabled_at timestamptz,
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL)),
  CHECK ((added_via = 'approved_request') = (add_request_id IS NOT NULL))
);

-- An account is never edited or removed: it can only be disabled, and a disabled one stays so.
CREATE FUNCTION operator_account_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'operator accounts cannot be deleted' USING ERRCODE = 'AF002';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.handle IS DISTINCT FROM OLD.handle
     OR NEW.display_name IS DISTINCT FROM OLD.display_name
     OR NEW.public_key IS DISTINCT FROM OLD.public_key
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.added_via IS DISTINCT FROM OLD.added_via
     OR NEW.add_request_id IS DISTINCT FROM OLD.add_request_id THEN
    RAISE EXCEPTION 'only the status of an operator account may change' USING ERRCODE = 'AF002';
  END IF;
  IF OLD.status = 'disabled' AND NEW.status <> 'disabled' THEN
    RAISE EXCEPTION 'a disabled operator cannot be re-enabled' USING ERRCODE = 'AF002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER operator_account_no_edit BEFORE UPDATE OR DELETE ON operator_account
  FOR EACH ROW EXECUTE FUNCTION operator_account_guard();
CREATE TRIGGER operator_account_no_truncate BEFORE TRUNCATE ON operator_account
  FOR EACH STATEMENT EXECUTE FUNCTION operator_account_guard();
ALTER TABLE operator_account ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- operator_request
-- ---------------------------------------------------------------------------------------------
CREATE TABLE operator_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('owner_recovery', 'add_operator')),
  requester_id uuid NOT NULL REFERENCES operator_account (id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> '' AND char_length(reason) <= 500),
  -- owner_recovery
  business_id uuid,
  owner_user_id uuid,
  owner_email text,
  verification_channel text CHECK (verification_channel IS NULL OR (btrim(verification_channel) <> '' AND char_length(verification_channel) <= 200)),
  -- add_operator
  new_handle text,
  new_display_name text,
  new_public_key text,
  new_fingerprint text,
  -- what the requester signed, and the signature (verified again at approval and by audit-verify)
  requester_payload text NOT NULL,
  requester_signature text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by uuid REFERENCES operator_account (id),
  decided_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  decision_payload text,
  decision_signature text,
  -- owner_recovery, once approved: the reset code row that was issued
  reset_id uuid,
  FOREIGN KEY (business_id, owner_user_id) REFERENCES app_user (business_id, id),
  CHECK (expires_at > created_at),
  CHECK (
    (kind = 'owner_recovery' AND business_id IS NOT NULL AND owner_user_id IS NOT NULL
       AND owner_email IS NOT NULL AND verification_channel IS NOT NULL
       AND new_handle IS NULL AND new_display_name IS NULL AND new_public_key IS NULL AND new_fingerprint IS NULL)
    OR
    (kind = 'add_operator' AND business_id IS NULL AND owner_user_id IS NULL
       AND owner_email IS NULL AND verification_channel IS NULL
       AND new_handle IS NOT NULL AND new_display_name IS NOT NULL
       AND new_public_key IS NOT NULL AND new_fingerprint IS NOT NULL)
  ),
  -- the heart of the two-person rule, enforced by the database:
  CHECK ((status = 'pending') = (decided_by IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
  CHECK ((decided_by IS NULL) = (decision_payload IS NULL)),
  CHECK ((decided_by IS NULL) = (decision_signature IS NULL)),
  CHECK (status NOT IN ('approved', 'rejected') OR decided_by <> requester_id),
  CHECK (status <> 'cancelled' OR decided_by = requester_id),
  CHECK ((status = 'approved' AND kind = 'owner_recovery') = (reset_id IS NOT NULL))
);
CREATE UNIQUE INDEX operator_request_one_pending_recovery
  ON operator_request (owner_user_id) WHERE status = 'pending' AND kind = 'owner_recovery';
CREATE UNIQUE INDEX operator_request_one_pending_add
  ON operator_request (new_fingerprint) WHERE status = 'pending' AND kind = 'add_operator';
CREATE UNIQUE INDEX operator_request_reset_unique ON operator_request (reset_id) WHERE reset_id IS NOT NULL;
CREATE INDEX operator_request_time_idx ON operator_request (created_at DESC);

ALTER TABLE operator_account
  ADD CONSTRAINT operator_account_add_request_fk FOREIGN KEY (add_request_id) REFERENCES operator_request (id);

-- A request is decided once: nothing about it changes afterwards, and what was asked never changes.
CREATE FUNCTION operator_request_guard() RETURNS trigger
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
  -- both people must be active operators at the moment of the decision
  IF NEW.status <> 'pending' AND NEW.status <> 'cancelled' THEN
    IF (SELECT count(*) FROM operator_account
         WHERE id IN (NEW.requester_id, NEW.decided_by) AND status = 'active') <> 2 THEN
      RAISE EXCEPTION 'requester and decider must both be active operators' USING ERRCODE = 'AF002';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER operator_request_no_edit BEFORE UPDATE OR DELETE ON operator_request
  FOR EACH ROW EXECUTE FUNCTION operator_request_guard();
CREATE TRIGGER operator_request_no_truncate BEFORE TRUNCATE ON operator_request
  FOR EACH STATEMENT EXECUTE FUNCTION operator_request_guard();
ALTER TABLE operator_request ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- operator_audit: who (authenticated), with whom, over which channel, with what outcome
-- ---------------------------------------------------------------------------------------------
-- `operator` (text) stays as the host the command ran on. The ids below are the authenticated
-- people. Rows written by the one-time bootstrap, and rows from before this migration, have none.
ALTER TABLE operator_audit
  ADD COLUMN operator_id uuid REFERENCES operator_account (id),
  ADD COLUMN co_operator_id uuid REFERENCES operator_account (id),
  ADD COLUMN verification_channel text CHECK (verification_channel IS NULL OR char_length(verification_channel) <= 200),
  ADD COLUMN outcome text CHECK (outcome IS NULL OR outcome ~ '^[a-z_]{2,40}$'),
  ADD COLUMN request_id uuid REFERENCES operator_request (id),
  ADD COLUMN signed_payload text,
  ADD COLUMN signature text,
  ADD CONSTRAINT operator_audit_signature_pair CHECK ((signed_payload IS NULL) = (signature IS NULL)),
  ADD CONSTRAINT operator_audit_signature_needs_operator CHECK (signature IS NULL OR operator_id IS NOT NULL),
  ADD CONSTRAINT operator_audit_co_operator_distinct CHECK (co_operator_id IS NULL OR co_operator_id <> operator_id);
CREATE UNIQUE INDEX operator_audit_signature_unique ON operator_audit (signature) WHERE signature IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- password_reset: an operator-issued code must belong to an approved two-person request
-- ---------------------------------------------------------------------------------------------
-- Operator-issued codes from 0004 were issued by one person with no approval. Any still unused is
-- spent here (FORCE is lifted for the statement, as in 0003/0004), so nothing issued under the old
-- rule can be redeemed after this migration.
ALTER TABLE password_reset NO FORCE ROW LEVEL SECURITY;
UPDATE password_reset SET used_at = now() WHERE issued_by_operator AND used_at IS NULL;
ALTER TABLE password_reset FORCE ROW LEVEL SECURITY;

ALTER TABLE password_reset ADD COLUMN operator_request_id uuid REFERENCES operator_request (id);
CREATE UNIQUE INDEX password_reset_operator_request_unique
  ON password_reset (operator_request_id) WHERE operator_request_id IS NOT NULL;
-- NOT VALID: rows issued by 0004's single-operator command (pilot) stay as they are; every new or
-- changed row must satisfy it.
ALTER TABLE password_reset
  ADD CONSTRAINT password_reset_operator_request CHECK ((operator_request_id IS NOT NULL) = issued_by_operator) NOT VALID;

CREATE FUNCTION password_reset_requires_approval() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  req operator_request%ROWTYPE;
BEGIN
  IF NEW.operator_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO req FROM operator_request WHERE id = NEW.operator_request_id;
  IF NOT FOUND OR req.kind <> 'owner_recovery' OR req.status <> 'approved'
     OR req.decided_by IS NULL OR req.decided_by = req.requester_id
     OR req.reset_id IS DISTINCT FROM NEW.id
     OR req.business_id IS DISTINCT FROM NEW.business_id
     OR req.owner_user_id IS DISTINCT FROM NEW.user_id THEN
    RAISE EXCEPTION 'an operator-issued reset code needs an approved two-person request for this owner'
      USING ERRCODE = 'AF002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER password_reset_requires_approval BEFORE INSERT ON password_reset
  FOR EACH ROW EXECUTE FUNCTION password_reset_requires_approval();

-- ---------------------------------------------------------------------------------------------
-- registration_invite: the email binding is mandatory, and the issuing operator is identified
-- ---------------------------------------------------------------------------------------------
-- Codes that were issued unbound under 0004 and are still open are withdrawn, because nobody can
-- say who they were meant for. Used, revoked or expired legacy rows are history and stay as they
-- are; that is why the constraints below are NOT VALID: they apply to every new row and every
-- change of a row, and to no legacy row that is still untouched.
UPDATE registration_invite SET revoked_at = now()
 WHERE bound_email IS NULL AND used_at IS NULL AND revoked_at IS NULL;

ALTER TABLE registration_invite ADD COLUMN created_by_operator_id uuid REFERENCES operator_account (id);
ALTER TABLE registration_invite
  ADD CONSTRAINT registration_invite_email_required CHECK (bound_email IS NOT NULL) NOT VALID,
  ADD CONSTRAINT registration_invite_operator_required CHECK (created_by_operator_id IS NOT NULL) NOT VALID;
