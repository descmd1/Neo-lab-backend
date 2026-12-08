-- Reverses 0007_unit_immutability.
DROP INDEX stock_event_unit_idx;
DROP TRIGGER unit_used_conversion_guard ON unit;
DROP FUNCTION forbid_used_unit_conversion_change();
