DROP TABLE device;
DROP TABLE app_user;
DROP TABLE business;
DROP FUNCTION validate_business_timezone();
DROP TABLE currency;
DROP FUNCTION enable_tenant_rls(regclass, text);
DROP FUNCTION forbid_business_id_change();
DROP FUNCTION set_updated_at();
DROP FUNCTION app_current_business();
