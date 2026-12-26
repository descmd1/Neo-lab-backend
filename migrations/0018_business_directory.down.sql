-- Restores the 0011 function, which finds no business under an ordinary (non-superuser) owner.
CREATE OR REPLACE FUNCTION alerts_list_businesses() RETURNS TABLE (business_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT b.id FROM public.business b ORDER BY b.id
$$;
DROP TRIGGER business_sync_directory ON business;
DROP FUNCTION sync_business_directory();
DROP TABLE business_directory;
