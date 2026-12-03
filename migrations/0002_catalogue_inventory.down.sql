DROP TABLE count_line;
DROP TABLE count_session;
DROP TRIGGER business_currency_immutable ON business;
DROP FUNCTION forbid_currency_change_with_history();
DROP TABLE batch;
-- the append-only triggers are dropped together with the table; this is a deliberate,
-- migration-only operation (the application role cannot do it)
DROP TABLE stock_event;
DROP FUNCTION forbid_stock_event_change();
DROP TRIGGER business_create_sync_state ON business;
DROP FUNCTION create_sync_state();
DROP TABLE sync_state;
DROP TABLE supplier;
DROP TABLE unit;
DROP TABLE product;
DROP TABLE category;
