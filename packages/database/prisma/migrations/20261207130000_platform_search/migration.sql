-- A-213, 5: the platform's search for a venue ("Lokali" in the console) finds
-- a part of the name whatever its case AND its diacritics: "cafe" finds
-- "Café Šimun", "simun" too, "ŠIM" too. It also looks at the legal name.
--
-- No extension (unaccent is not available everywhere we run): the letters a
-- venue name in Croatia (and its neighbours) may carry are folded by hand.
-- IMMUTABLE and plain SQL, so it is inlined and costs nothing measurable at
-- the size of the directory (venues, not orders).

CREATE FUNCTION tf_fold(p_text text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT translate(
    lower(p_text),
    'čćžšđáàâäãåéèêëíìîïóòôöõúùûüýÿñçłőű',
    'cczsdaaaaaaeeeeiiiiooooouuuuyynclou'
  )
$$;

REVOKE ALL ON FUNCTION tf_fold(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tf_fold(text) TO tableflow_app;

CREATE OR REPLACE FUNCTION platform_venue_directory(
  p_query text DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS TABLE (
  id uuid,
  name text,
  legal_name text,
  city text,
  status venue_status,
  created_at timestamptz,
  table_count integer,
  has_published_plan boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_needle text := tf_fold(btrim(COALESCE(p_query, '')));
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT v.id, v.name, v.legal_name, v.city, v.status, v.created_at,
         (SELECT count(*)::integer FROM tables AS t
           WHERE t.venue_id = v.id AND t.deleted_at IS NULL),
         EXISTS (SELECT 1 FROM floor_plans AS f
                  WHERE f.venue_id = v.id AND f.deleted_at IS NULL
                    AND f.published_number IS NOT NULL)
  FROM venues AS v
  WHERE v_needle = ''
     OR position(v_needle IN tf_fold(v.name)) > 0
     OR position(v_needle IN tf_fold(COALESCE(v.legal_name, ''))) > 0
  ORDER BY v.created_at DESC, v.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0);
END
$$;
