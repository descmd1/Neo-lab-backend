-- 0004_operator_access (Prompt 3 decisions: invite-only registration, operator-run owner recovery)
--
-- Adds:
--   registration_invite : one-time codes an OPERATOR issues so a new business may register. It is
--                         global (it exists before any business does), holds only SHA-256 hashes,
--                         and the runtime role may read it and mark a code used but can never
--                         create, extend or delete one.
--   operator_audit      : append-only record of every operator command (who, why, what). Global,
--                         no runtime privileges at all.
--   password_reset      : created_by may be empty when an operator issued the code.

-- ---------------------------------------------------------------------------------------------
-- registration_invite
-- ---------------------------------------------------------------------------------------------
CREATE TABLE registration_invite (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  -- who or what this code is for (a pilot business name or ticket); never a secret
  note text NOT NULL CHECK (btrim(note) <> '' AND char_length(note) <= 200),
  -- optional: when set, only this (lower-case) email address may register with the code
  bound_email text CHECK (
    bound_email IS NULL
    OR (bound_email = lower(btrim(bound_email)) AND char_length(bound_email) BETWEEN 3 AND 254)
  ),
  created_by_operator text NOT NULL CHECK (btrim(created_by_operator) <> '' AND char_length(created_by_operator) <= 200),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  used_at timestamptz,
  used_business_id uuid REFERENCES business (id),
  CHECK (expires_at > created_at),
  CHECK ((used_at IS NULL) = (used_business_id IS NULL)),
  CHECK (used_at IS NULL OR revoked_at IS NULL)
);

-- ---------------------------------------------------------------------------------------------
-- operator_audit (append-only, global)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE operator_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL,
  operator text NOT NULL CHECK (btrim(operator) <> '' AND char_length(operator) <= 200),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_.]{0,63}$'),
  reason text NOT NULL CHECK (btrim(reason) <> '' AND char_length(reason) <= 500),
  business_id uuid REFERENCES business (id),
  target_user_id uuid,
  -- ids, labels and expiry times only; never a code, password or hash
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  FOREIGN KEY (business_id, target_user_id) REFERENCES app_user (business_id, id),
  CHECK (target_user_id IS NULL OR business_id IS NOT NULL)
);
CREATE INDEX operator_audit_time_idx ON operator_audit (created_at DESC);

CREATE FUNCTION forbid_operator_audit_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'operator audit is append-only' USING ERRCODE = 'AF001';
END $$;
CREATE TRIGGER operator_audit_no_update_delete BEFORE UPDATE OR DELETE ON operator_audit
  FOR EACH ROW EXECUTE FUNCTION forbid_operator_audit_change();
CREATE TRIGGER operator_audit_no_truncate BEFORE TRUNCATE ON operator_audit
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_operator_audit_change();

-- No policy is defined: with RLS enabled, a role that is neither the owner nor a superuser (the
-- runtime role) sees nothing even if a grant were added by mistake. grantRuntimeRole also revokes.
ALTER TABLE operator_audit ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------------------------
-- password_reset: an operator-issued owner reset has no creating user
-- ---------------------------------------------------------------------------------------------
ALTER TABLE password_reset ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE password_reset ADD COLUMN issued_by_operator boolean NOT NULL DEFAULT false;
ALTER TABLE password_reset
  ADD CONSTRAINT password_reset_issuer CHECK ((created_by IS NULL) = issued_by_operator);
