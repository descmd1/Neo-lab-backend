-- Reverses 0014_operator_web_auth (restores the 0013 signed-audit policy). Operator web credentials and
-- sessions are deleted with their tables; the signed Ed25519 identities and audit are untouched.
DROP TRIGGER registration_invite_requires_audit ON registration_invite;
DROP FUNCTION registration_invite_requires_audit();

DROP POLICY operator_audit_api_insert ON operator_audit;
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
    AND EXISTS (SELECT 1 FROM operator_account a WHERE a.id = operator_id AND a.status = 'active')
  );

DROP TABLE operator_session;
DROP TABLE operator_credential;
