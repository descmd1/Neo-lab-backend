-- Reverses 0006_operator_identity. Operator-issued reset codes keep the 0004 shape (no request id).
ALTER TABLE registration_invite DROP CONSTRAINT registration_invite_operator_required;
ALTER TABLE registration_invite DROP CONSTRAINT registration_invite_email_required;
ALTER TABLE registration_invite DROP COLUMN created_by_operator_id;

DROP TRIGGER password_reset_requires_approval ON password_reset;
DROP FUNCTION password_reset_requires_approval();
ALTER TABLE password_reset DROP CONSTRAINT password_reset_operator_request;
DROP INDEX password_reset_operator_request_unique;
ALTER TABLE password_reset DROP COLUMN operator_request_id;

DROP INDEX operator_audit_signature_unique;
ALTER TABLE operator_audit
  DROP CONSTRAINT operator_audit_co_operator_distinct,
  DROP CONSTRAINT operator_audit_signature_needs_operator,
  DROP CONSTRAINT operator_audit_signature_pair,
  DROP COLUMN signature,
  DROP COLUMN signed_payload,
  DROP COLUMN request_id,
  DROP COLUMN outcome,
  DROP COLUMN verification_channel,
  DROP COLUMN co_operator_id,
  DROP COLUMN operator_id;

ALTER TABLE operator_account DROP CONSTRAINT operator_account_add_request_fk;
DROP TABLE operator_request;
DROP FUNCTION operator_request_guard();
DROP TABLE operator_account;
DROP FUNCTION operator_account_guard();
