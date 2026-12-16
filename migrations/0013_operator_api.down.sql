-- Reverses 0013_operator_api: the application loses all access to the operator tables again.
-- (The column grants are removed by grantRuntimeRole, which migrate runs after every change.)
DROP POLICY operator_audit_api_insert ON operator_audit;
DROP POLICY operator_account_api_read ON operator_account;
DROP TRIGGER registration_invite_revoke_guard ON registration_invite;
DROP FUNCTION registration_invite_revoke_guard();
