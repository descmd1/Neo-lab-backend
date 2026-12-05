-- 0003 identity & access (BE-04 auth, BE-05 RBAC, BE-06 staff invites), decision D-011.
--
-- Adds: auth_session, refresh_token, invite, password_reset, audit_log (all tenant tables with
-- forced row-level security) and login_identity + auth_resolve_login() (the one deliberate way to
-- find a user *before* a business is known, see the long comment below).

-- ---------------------------------------------------------------------------------------------
-- app_user / device refinements
-- ---------------------------------------------------------------------------------------------

-- D-011: the owner signs up with an email address. Staff may use an email or a phone number.
ALTER TABLE app_user
  ADD CONSTRAINT app_user_owner_has_email CHECK (role <> 'owner' OR email IS NOT NULL);

-- A session may only be bound to a device that belongs to the same user.
ALTER TABLE device ADD CONSTRAINT device_business_id_user_key UNIQUE (business_id, id, user_id);

-- ---------------------------------------------------------------------------------------------
-- login_identity + auth_resolve_login(): the SECURITY DEFINER login lookup
--
-- Problem: app_user is protected by row-level security, so a request that has not yet chosen a
-- business (login) cannot find its own user row, and weakening the policy would expose every
-- tenant. Solution, in three parts:
--   1. login_identity holds ONLY (identifier, business_id, user_id): no password hash, no name, no
--      role. It is maintained by a trigger on app_user, so it cannot drift.
--   2. The runtime role has NO privilege on login_identity (and RLS is enabled on it with no
--      policy, so even an accidental grant would show nothing). It cannot list identifiers.
--   3. auth_resolve_login(text) is SECURITY DEFINER with a pinned search_path. It answers one
--      exact-match question ("which business/user owns this email or phone?") and returns two
--      uuids. The application then opens a normal tenant transaction for that business, and reads
--      the password hash through the ordinary row-level-security policy.
-- Why a separate table rather than a definer function over app_user: app_user has FORCE ROW LEVEL
-- SECURITY, which also binds the table owner, so a definer function owned by an ordinary
-- (non-superuser, non-BYPASSRLS) migration role would see zero rows. login_identity needs no such
-- exemption. This is proven with a non-superuser owner in test/integration/login-lookup.test.ts.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE login_identity (
  identifier text PRIMARY KEY CHECK (
    identifier = lower(btrim(identifier)) AND char_length(identifier) BETWEEN 3 AND 254
  ),
  business_id uuid NOT NULL REFERENCES business (id),
  user_id uuid NOT NULL,
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id) ON DELETE CASCADE
);
CREATE INDEX login_identity_user_idx ON login_identity (user_id);
REVOKE ALL ON login_identity FROM PUBLIC;
-- enabled but without a policy: denies everyone except the owner (deliberately NOT forced)
ALTER TABLE login_identity ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION sync_login_identity() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.email IS NOT DISTINCT FROM OLD.email AND NEW.phone IS NOT DISTINCT FROM OLD.phone THEN
      RETURN NULL;
    END IF;
    DELETE FROM public.login_identity WHERE user_id = NEW.id;
  END IF;
  IF NEW.email IS NOT NULL THEN
    INSERT INTO public.login_identity (identifier, business_id, user_id)
      VALUES (NEW.email, NEW.business_id, NEW.id);
  END IF;
  IF NEW.phone IS NOT NULL THEN
    INSERT INTO public.login_identity (identifier, business_id, user_id)
      VALUES (NEW.phone, NEW.business_id, NEW.id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION sync_login_identity() FROM PUBLIC;

CREATE TRIGGER app_user_sync_login_identity AFTER INSERT OR UPDATE OF email, phone ON app_user
  FOR EACH ROW EXECUTE FUNCTION sync_login_identity();

-- users created before this migration (the table owner is exempt from FORCE only while it is off)
ALTER TABLE app_user NO FORCE ROW LEVEL SECURITY;
INSERT INTO login_identity (identifier, business_id, user_id)
  SELECT email, business_id, id FROM app_user WHERE email IS NOT NULL;
INSERT INTO login_identity (identifier, business_id, user_id)
  SELECT phone, business_id, id FROM app_user WHERE phone IS NOT NULL;
ALTER TABLE app_user FORCE ROW LEVEL SECURITY;

CREATE FUNCTION auth_resolve_login(p_identifier text)
  RETURNS TABLE (business_id uuid, user_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT li.business_id, li.user_id
    FROM public.login_identity li
   WHERE char_length(p_identifier) <= 254
     AND li.identifier = lower(btrim(p_identifier))
$$;
-- EXECUTE is granted to the runtime role by `grantRuntimeRole` (migrations never name roles).
REVOKE ALL ON FUNCTION auth_resolve_login(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- auth_session: one signed-in device. Revoking the session revokes every token it ever issued.
-- Timestamps are written by the application clock (never defaulted) so expiry is testable.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE auth_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text CHECK (
    revoked_reason IN (
      'logout', 'reuse_detected', 'password_changed', 'password_reset', 'user_deactivated'
    )
  ),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, device_id, user_id) REFERENCES device (business_id, id, user_id),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX auth_session_user_idx ON auth_session (business_id, user_id);
CREATE TRIGGER auth_session_business_immutable BEFORE UPDATE ON auth_session
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('auth_session');

-- refresh tokens are opaque; only a SHA-256 hash is stored. A token is single-use (used_at); the
-- application treats presenting a used token as theft and revokes the whole session.
CREATE TABLE refresh_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  session_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  UNIQUE (business_id, token_hash),
  FOREIGN KEY (business_id, session_id) REFERENCES auth_session (business_id, id),
  CHECK (expires_at > created_at)
);
CREATE INDEX refresh_token_session_idx ON refresh_token (business_id, session_id);
CREATE TRIGGER refresh_token_business_immutable BEFORE UPDATE ON refresh_token
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('refresh_token');

-- ---------------------------------------------------------------------------------------------
-- invite (staff join codes) and password_reset (admin-issued reset codes). Both are single-use,
-- expiring, stored hashed, and revocable. The role of an invite can never be 'owner'.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE invite (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  role text NOT NULL CHECK (role IN ('manager', 'attendant')),
  invitee_name text CHECK (invitee_name IS NULL OR (btrim(invitee_name) <> '' AND char_length(invitee_name) <= 200)),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_user_id uuid,
  revoked_at timestamptz,
  UNIQUE (business_id, id),
  UNIQUE (business_id, token_hash),
  FOREIGN KEY (business_id, created_by) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, accepted_user_id) REFERENCES app_user (business_id, id),
  CHECK (expires_at > created_at),
  CHECK ((accepted_at IS NULL) = (accepted_user_id IS NULL)),
  CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX invite_business_idx ON invite (business_id, created_at DESC);
CREATE TRIGGER invite_business_immutable BEFORE UPDATE ON invite
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('invite');

-- defence in depth against privilege escalation: whoever accepts an invite becomes exactly the
-- invited role, whatever the application code does.
CREATE FUNCTION invite_accept_role_matches() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.accepted_user_id IS NOT NULL AND (
    SELECT u.role FROM app_user u
     WHERE u.business_id = NEW.business_id AND u.id = NEW.accepted_user_id
  ) IS DISTINCT FROM NEW.role THEN
    RAISE EXCEPTION 'accepted user role must equal the invited role' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER invite_accept_role_matches AFTER INSERT OR UPDATE ON invite
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION invite_accept_role_matches();

CREATE TABLE password_reset (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  user_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  UNIQUE (business_id, token_hash),
  FOREIGN KEY (business_id, user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, created_by) REFERENCES app_user (business_id, id),
  CHECK (expires_at > created_at)
);
CREATE INDEX password_reset_user_idx ON password_reset (business_id, user_id);
CREATE TRIGGER password_reset_business_immutable BEFORE UPDATE ON password_reset
  FOR EACH ROW EXECUTE FUNCTION forbid_business_id_change();
SELECT enable_tenant_rls('password_reset');

-- ---------------------------------------------------------------------------------------------
-- audit_log: append-only record of security-relevant actions and denied attempts (D-012).
-- Never holds secrets, passwords, tokens or codes; metadata is ids and role names only.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES business (id),
  actor_user_id uuid,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_.]{0,63}$'),
  outcome text NOT NULL CHECK (outcome IN ('success', 'denied')),
  target_user_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  request_id text CHECK (request_id IS NULL OR char_length(request_id) <= 128),
  created_at timestamptz NOT NULL,
  FOREIGN KEY (business_id, actor_user_id) REFERENCES app_user (business_id, id),
  FOREIGN KEY (business_id, target_user_id) REFERENCES app_user (business_id, id)
);
CREATE INDEX audit_log_business_time_idx ON audit_log (business_id, created_at DESC);

CREATE FUNCTION forbid_audit_log_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit log is append-only' USING ERRCODE = 'AF001';
END $$;
CREATE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_log_change();
SELECT enable_tenant_rls('audit_log');
