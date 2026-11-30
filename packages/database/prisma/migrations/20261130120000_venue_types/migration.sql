-- =============================================================================
-- A-205 phase 1: venue types and per-venue features.
--
-- A venue has a type (CAFE_BAR | RESTAURANT), the name of a profile applied
-- once when the venue is created (packages/shared/src/venue-profiles.ts). The
-- code checks features, never the type.
--
-- `venue_features` holds one row per ENABLED feature; no row means off. Every
-- existing venue becomes CAFE_BAR with no rows: exactly today's behaviour.
--
-- Only a platform administrator changes the type or a feature, through the two
-- SECURITY DEFINER functions below; the runtime role only reads (its venue's
-- rows, by RLS).
-- =============================================================================

ALTER TABLE venues ADD COLUMN venue_type TEXT NOT NULL DEFAULT 'CAFE_BAR';
ALTER TABLE venues ADD CONSTRAINT venues_venue_type_valid
  CHECK (venue_type IN ('CAFE_BAR', 'RESTAURANT'));

CREATE TABLE "venue_features" (
    "venue_id" UUID NOT NULL,
    "feature" TEXT NOT NULL,
    "enabled_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "enabled_by_user_id" UUID,

    CONSTRAINT "venue_features_pkey" PRIMARY KEY ("venue_id", "feature")
);

CREATE INDEX "venue_features_enabled_by_user_id_idx" ON "venue_features"("enabled_by_user_id");

ALTER TABLE "venue_features" ADD CONSTRAINT "venue_features_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "venue_features" ADD CONSTRAINT "venue_features_enabled_by_user_id_fkey"
  FOREIGN KEY ("enabled_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Mirrors VENUE_FEATURES in packages/shared (a database test compares them).
ALTER TABLE venue_features ADD CONSTRAINT venue_features_feature_valid
  CHECK (feature IN ('kitchen_flow', 'stations', 'allergens', 'time_availability'));

ALTER TABLE venue_features ENABLE ROW LEVEL SECURITY;
CREATE POLICY venue_features_select ON venue_features FOR SELECT
  USING (venue_id = (SELECT app_venue_id()));

REVOKE ALL ON venue_features FROM PUBLIC;
GRANT SELECT ON venue_features TO tableflow_app;
REVOKE ALL ON venue_features FROM tableflow_worker;

-- Sets the type of the CURRENT venue (the transaction's context). Platform
-- administrators only. Answers the type it had.
CREATE FUNCTION platform_set_venue_type(p_venue_id uuid, p_venue_type text)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_before text;
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_venue_id IS DISTINCT FROM app_venue_id() THEN
    RAISE EXCEPTION 'not the current venue' USING ERRCODE = '42501';
  END IF;

  SELECT v.venue_type INTO v_before FROM venues AS v WHERE v.id = p_venue_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'venue not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE venues SET venue_type = p_venue_type WHERE id = p_venue_id;
  RETURN v_before;
END
$$;

-- Turns one feature of the CURRENT venue on or off. Platform administrators
-- only. Answers whether anything changed.
CREATE FUNCTION platform_set_venue_feature(p_venue_id uuid, p_feature text, p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_venue_id IS DISTINCT FROM app_venue_id() THEN
    RAISE EXCEPTION 'not the current venue' USING ERRCODE = '42501';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'platform_set_venue_feature: enabled is required' USING ERRCODE = '22023';
  END IF;

  IF p_enabled THEN
    INSERT INTO venue_features (venue_id, feature, enabled_by_user_id)
    VALUES (p_venue_id, p_feature, app_user_id())
    ON CONFLICT (venue_id, feature) DO NOTHING;
  ELSE
    DELETE FROM venue_features AS f WHERE f.venue_id = p_venue_id AND f.feature = p_feature;
  END IF;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END
$$;

REVOKE ALL ON FUNCTION platform_set_venue_type(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform_set_venue_feature(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_set_venue_type(uuid, text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION platform_set_venue_feature(uuid, text, boolean) TO tableflow_app;
