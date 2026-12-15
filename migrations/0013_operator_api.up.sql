-- 0013_operator_api (Platform Operator registration invitations over HTTP)
--
-- Until now the application role could do nothing with the operator tables: invitations were issued
-- only by the `operator` command run with the database-owner credential. The operator HTTP API runs
-- as the ordinary application role, so this migration gives that role the NARROWEST access that
-- lets it work, and no more. Nothing here gives the application the database-owner credential.
--
--   operator_account  : the application may READ an operator's public identity (never edit one).
--                       Column grants (see grantRuntimeRole) limit this to id, handle, display
--                       name, public key, fingerprint and status.
--   operator_audit    : the application may INSERT, and only a row that carries an operator id and
--                       a signature, for one of the four registration-invitation actions. It can
--                       never read, change or delete audit rows (the append-only triggers and the
--                       missing SELECT/UPDATE/DELETE grants stay as they were). A signature may be
--                       used once (unique index from 0006), which is what stops a replayed request.
--   registration_invite: the application may INSERT a bound, operator-attributed invitation and set
--                       `revoked_at` on an open one (column grants). Nothing else changes.
--
-- The application cannot create a valid signature: it never holds a private key. Anything it
-- inserts without one is refused by the policy below.

CREATE POLICY operator_account_api_read ON operator_account
  FOR SELECT USING (true);

CREATE POLICY operator_audit_api_insert ON operator_audit
  FOR INSERT WITH CHECK (
    operator_id IS NOT NULL
    AND signature IS NOT NULL
    AND signed_payload IS NOT NULL
    AND outcome = 'success'
    AND action IN (
      'operator.registration_invite_created',
      'operator.registration_invite_revoked',
      'operator.registration_invites_listed',
      'operator.registration_invite_viewed'
    )
    -- the audited operator must be an active registered operator
    AND EXISTS (SELECT 1 FROM operator_account a WHERE a.id = operator_id AND a.status = 'active')
  );

-- The application may revoke an open invitation; it can never un-revoke one or move the date.
CREATE FUNCTION registration_invite_revoke_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'a revoked registration invitation cannot be changed' USING ERRCODE = 'AF002';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER registration_invite_revoke_guard BEFORE UPDATE OF revoked_at ON registration_invite
  FOR EACH ROW EXECUTE FUNCTION registration_invite_revoke_guard();
