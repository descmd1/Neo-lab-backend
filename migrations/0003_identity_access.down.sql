-- 0003 down: drops identity & access objects in dependency order.
DROP TABLE audit_log;
DROP FUNCTION forbid_audit_log_change();
DROP TABLE password_reset;
DROP TABLE invite;
DROP FUNCTION invite_accept_role_matches();
DROP TABLE refresh_token;
DROP TABLE auth_session;
DROP FUNCTION auth_resolve_login(text);
DROP TRIGGER app_user_sync_login_identity ON app_user;
DROP FUNCTION sync_login_identity();
DROP TABLE login_identity;
ALTER TABLE device DROP CONSTRAINT device_business_id_user_key;
ALTER TABLE app_user DROP CONSTRAINT app_user_owner_has_email;
