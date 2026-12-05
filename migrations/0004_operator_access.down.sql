-- Reverses 0004_operator_access. Operator-issued reset codes cannot exist without the new columns,
-- so they are removed first (FORCE is lifted for the duration, as in 0003's backfill).
ALTER TABLE password_reset NO FORCE ROW LEVEL SECURITY;
DELETE FROM password_reset WHERE issued_by_operator;
ALTER TABLE password_reset FORCE ROW LEVEL SECURITY;

ALTER TABLE password_reset DROP CONSTRAINT password_reset_issuer;
ALTER TABLE password_reset DROP COLUMN issued_by_operator;
ALTER TABLE password_reset ALTER COLUMN created_by SET NOT NULL;

DROP TABLE operator_audit;
DROP FUNCTION forbid_operator_audit_change();
DROP TABLE registration_invite;
