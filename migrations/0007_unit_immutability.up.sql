-- 0007 unit immutability (D-054, decision of 2026-12-06): once a stock event refers to a unit, that
-- unit's conversion factor (and whether it is the base unit) never changes. A different factor is
-- a new unit row; the old row is deactivated and keeps its factor, so history converts as it did.
-- Label, price and the sale/fraction flags may still change. The API checks this first and answers
-- 409 with an explanation; this trigger is the backstop for any other path.

CREATE FUNCTION forbid_used_unit_conversion_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.factor IS DISTINCT FROM OLD.factor OR NEW.is_base IS DISTINCT FROM OLD.is_base THEN
    IF EXISTS (
      SELECT 1 FROM stock_event
       WHERE business_id = OLD.business_id AND (payload ->> 'unitId') = OLD.id::text
    ) THEN
      RAISE EXCEPTION 'the conversion factor of a unit used by stock events cannot change'
        USING ERRCODE = 'AF001';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER unit_used_conversion_guard BEFORE UPDATE OF factor, is_base ON unit
  FOR EACH ROW EXECUTE FUNCTION forbid_used_unit_conversion_change();

-- the guard and the API look events up by the unit they name
CREATE INDEX stock_event_unit_idx ON stock_event (business_id, (payload ->> 'unitId'))
  WHERE (payload ->> 'unitId') IS NOT NULL;
