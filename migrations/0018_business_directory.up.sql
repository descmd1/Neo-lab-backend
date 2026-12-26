-- 0018 business directory: lets the scheduled jobs find every business under an ordinary owner.
--
-- alerts_list_businesses() (0011) is SECURITY DEFINER and read `business`, which has FORCE row-level
-- security. That binds the table owner too, so under a migration role that is neither superuser nor
-- BYPASSRLS the function returned no rows: no alert was ever created and nothing was cleaned up, with
-- no error. The same pattern as login_identity (0003) fixes it: a table of ids only, kept by a
-- trigger, with row-level security enabled, not forced and without a policy. The runtime role has no
-- privilege on it; it can only call the function. No tenant policy changes.

CREATE TABLE business_directory (
  business_id uuid PRIMARY KEY REFERENCES business (id) ON DELETE CASCADE
);
REVOKE ALL ON business_directory FROM PUBLIC;
ALTER TABLE business_directory ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION sync_business_directory() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.business_directory (business_id) VALUES (NEW.id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION sync_business_directory() FROM PUBLIC;

CREATE TRIGGER business_sync_directory AFTER INSERT ON business
  FOR EACH ROW EXECUTE FUNCTION sync_business_directory();

-- businesses created before this migration (the table owner is exempt from FORCE only while it is off;
-- ALTER TABLE holds an exclusive lock until the migration's transaction ends)
ALTER TABLE business NO FORCE ROW LEVEL SECURITY;
INSERT INTO business_directory (business_id) SELECT id FROM business;
ALTER TABLE business FORCE ROW LEVEL SECURITY;

-- replaced in place, so the runtime role keeps its EXECUTE grant and PUBLIC still has none.
-- It fails loudly, rather than answering "no businesses", if row-level security would hide rows.
CREATE OR REPLACE FUNCTION alerts_list_businesses() RETURNS TABLE (business_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF row_security_active('public.business_directory') THEN
    RAISE EXCEPTION 'row-level security hides the business directory from the function owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT d.business_id FROM public.business_directory d ORDER BY d.business_id;
END $$;
