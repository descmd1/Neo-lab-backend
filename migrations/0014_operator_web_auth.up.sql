-- 0014_operator_web_auth (D-071: Platform Operator dashboard sign-in with password + TOTP sessions)
--
-- Amends D-045 for routine dashboard actions only. The Ed25519 identities, signed audit and two-person
-- requests of 0006 stay exactly as they are and still govern operator provisioning and Owner recovery.
--
--   operator_credential : one row per operator who may use the dashboard. Created only by the signed
--                         `operator` command (the application can never create or delete one). Holds an
--                         Argon2id password hash, the TOTP secret ENCRYPTED with an application key that
--                         is not in the database, and the hashes of unused one-time recovery codes.
--   operator_session    : server-side sessions. The bearer token is an opaque random value; only its
--                         SHA-256 is stored. A session starts "pending" (password proven, MFA not yet)
--                         and becomes "active" only after MFA. Revocable at any time.
--   operator_audit      : the application may now also insert UNSIGNED rows for session-attributed
--                         actions (below). Signed rows can no longer be inserted by the application.
--   registration_invite : a deferred trigger requires an audit row for every invitation created or
--                         revoked, in the same transaction (the "no invitation without its audit row"
--                         consistency guarantee). It protects against bugs and raw writes; it cannot stop
--                         a compromised application from writing both rows (see D-071).

CREATE TABLE operator_credential (
  operator_id uuid PRIMARY KEY REFERENCES operator_account (id),
  email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  -- true after the command sets a temporary password; the operator must choose their own at first sign-in
  must_change_password boolean NOT NULL DEFAULT true,
  password_changed_at timestamptz NOT NULL,
  -- 'v1.' + base64 of iv | tag | ciphertext (AES-256-GCM, bound to the operator id)
  totp_secret_enc text,
  -- NULL until a valid code confirms enrolment; MFA is mandatory, so no session becomes active before it
  totp_enrolled_at timestamptz,
  -- the last accepted 30-second step: a code can be used once (replay guard)
  totp_last_step bigint,
  recovery_code_hashes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (totp_enrolled_at IS NULL OR totp_secret_enc IS NOT NULL)
);
ALTER TABLE operator_credential ENABLE ROW LEVEL SECURITY;
CREATE POLICY operator_credential_api ON operator_credential FOR SELECT USING (true);
CREATE POLICY operator_credential_api_update ON operator_credential FOR UPDATE USING (true) WITH CHECK (true);

CREATE TABLE operator_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id uuid NOT NULL REFERENCES operator_account (id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  stage text NOT NULL CHECK (stage IN ('password_change', 'mfa_enrolment', 'mfa_required', 'active')),
  created_at timestamptz NOT NULL,
  -- absolute end of this stage (a pending stage is short; an active session is capped)
  expires_at timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  mfa_failures integer NOT NULL DEFAULT 0 CHECK (mfa_failures >= 0),
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IS NULL OR char_length(revoked_reason) <= 60),
  CHECK (idle_expires_at <= expires_at)
);
CREATE INDEX operator_session_operator_idx ON operator_session (operator_id) WHERE revoked_at IS NULL;
ALTER TABLE operator_session ENABLE ROW LEVEL SECURITY;
CREATE POLICY operator_session_api_select ON operator_session FOR SELECT USING (true);
CREATE POLICY operator_session_api_insert ON operator_session FOR INSERT WITH CHECK (true);
CREATE POLICY operator_session_api_update ON operator_session FOR UPDATE USING (true) WITH CHECK (true);

-- operator_audit: session-attributed rows replace the signed HTTP rows of 0013
DROP POLICY operator_audit_api_insert ON operator_audit;
CREATE POLICY operator_audit_api_insert ON operator_audit
  FOR INSERT WITH CHECK (
    operator_id IS NOT NULL
    AND signature IS NULL
    AND signed_payload IS NULL
    AND outcome IN ('success', 'refused')
    AND (
      -- sign-in events, including refusals for a disabled operator
      (action IN (
        'operator.session_login', 'operator.session_login_refused', 'operator.mfa_enrolled',
        'operator.mfa_verified', 'operator.mfa_refused', 'operator.session_logout',
        'operator.sessions_revoked', 'operator.password_changed'
      ) AND EXISTS (SELECT 1 FROM operator_account a WHERE a.id = operator_id))
      OR
      -- privileged actions: only for an ACTIVE operator
      (action IN ('operator.registration_invite_created', 'operator.registration_invite_revoked')
        AND outcome = 'success'
        AND EXISTS (SELECT 1 FROM operator_account a WHERE a.id = operator_id AND a.status = 'active'))
    )
  );

-- No invitation (and no revocation) without its audit row, checked at commit.
CREATE FUNCTION registration_invite_requires_audit() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by_operator_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM operator_audit a
       WHERE a.action = 'operator.registration_invite_created'
         AND a.operator_id = NEW.created_by_operator_id
         AND a.metadata ->> 'registrationInviteId' = NEW.id::text
    ) THEN
      RAISE EXCEPTION 'a registration invitation needs its operator audit record' USING ERRCODE = 'AF002';
    END IF;
  ELSIF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM operator_audit a
       WHERE a.action = 'operator.registration_invite_revoked'
         AND a.metadata ->> 'registrationInviteId' = NEW.id::text
    ) THEN
      RAISE EXCEPTION 'revoking a registration invitation needs its operator audit record' USING ERRCODE = 'AF002';
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER registration_invite_requires_audit
  AFTER INSERT OR UPDATE OF revoked_at ON registration_invite
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION registration_invite_requires_audit();
