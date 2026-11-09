-- =============================================================================
-- The platform console (A-188, phase E2). Additive: two read-only functions.
-- =============================================================================

-- The platform's list of venues, with what it needs to see to set them up: the
-- number of live tables and whether a floor plan is published. Searched by name
-- (case-insensitive substring; no LIKE, so the search text has no wildcards).
-- Nothing about orders, guests or staff.
CREATE FUNCTION platform_venue_directory(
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
  WHERE p_query IS NULL OR btrim(p_query) = ''
     OR position(lower(btrim(p_query)) IN lower(v.name)) > 0
  ORDER BY v.created_at DESC, v.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0);
END
$$;

REVOKE ALL ON FUNCTION platform_venue_directory(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_venue_directory(text, integer, integer) TO tableflow_app;

-- The names of the platform administrators who changed the CURRENT venue
-- (app_venue_id()), for its audit log: "Platforma (Ana)". They are not members,
-- so RLS on users hides them from the venue's staff. Read at display time, never
-- copied into the append-only log, so a pseudonymised account shows as such.
-- Only users that appear as a PLATFORM actor of this venue; only id and name.
CREATE FUNCTION audit_platform_actors()
RETURNS TABLE (id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.name
  FROM users AS u
  WHERE (SELECT app_venue_id()) IS NOT NULL
    AND u.id IN (
      SELECT a.actor_user_id FROM audit_logs AS a
      WHERE a.venue_id = (SELECT app_venue_id())
        AND a.actor_type = 'PLATFORM'
        AND a.actor_user_id IS NOT NULL
    )
$$;

REVOKE ALL ON FUNCTION audit_platform_actors() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_platform_actors() TO tableflow_app;
