-- Local development only. The runtime role must NOT be a superuser or have BYPASSRLS, otherwise
-- row-level security (tenant isolation) would be skipped. Migrations run as the owner role `afro`.
CREATE ROLE afro_app LOGIN PASSWORD 'local-dev-only-app-password' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE afro_dev TO afro_app;
