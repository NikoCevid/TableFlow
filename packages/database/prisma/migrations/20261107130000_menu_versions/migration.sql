-- =============================================================================
-- A version of each venue's menu (A-184): asking "did the menu change?" costs one
-- primary-key read instead of assembling the whole menu.
--
-- A trigger on everything the guest menu is built from raises the counter in the
-- same transaction as the change. Not max(updated_at): that is the start of a
-- transaction, so a change that started earlier and committed later would not
-- raise it, and its guests would be told "nothing changed" until the next change.
--
-- Additive. Every existing venue starts at version 1; a venue opened later has no
-- row (version 0) until its menu first changes.
-- =============================================================================

CREATE TABLE "menu_versions" (
    "venue_id" UUID NOT NULL,
    "version" BIGINT NOT NULL,

    CONSTRAINT "menu_versions_pkey" PRIMARY KEY ("venue_id"),
    CONSTRAINT "menu_versions_version_check" CHECK (version >= 1)
);

ALTER TABLE "menu_versions" ADD CONSTRAINT "menu_versions_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE menu_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON menu_versions FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));

-- The API only reads it; the trigger below is the one writer.
REVOKE ALL ON menu_versions FROM PUBLIC;
GRANT SELECT ON menu_versions TO tableflow_app;

CREATE TRIGGER menu_versions_venue_immutable BEFORE UPDATE OF venue_id ON menu_versions
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change();

-- SECURITY DEFINER: the API role has no write privilege on the table; the function
-- raises exactly the counter of the venue of the row being written.
CREATE FUNCTION tf_mark_menu_changed() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_venue_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_venue_id := OLD.venue_id;
  ELSE
    v_venue_id := NEW.venue_id;
  END IF;
  INSERT INTO menu_versions (venue_id, version) VALUES (v_venue_id, 1)
  ON CONFLICT (venue_id) DO UPDATE SET version = menu_versions.version + 1;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION tf_mark_menu_changed() FROM PUBLIC;

-- Every existing venue gets its starting version.
INSERT INTO menu_versions (venue_id, version)
SELECT id, 1 FROM venues
ON CONFLICT (venue_id) DO NOTHING;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'categories', 'products', 'modifier_groups', 'modifiers', 'product_modifier_groups'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I '
      'FOR EACH ROW EXECUTE FUNCTION tf_mark_menu_changed()',
      t || '_mark_menu_changed', t);
  END LOOP;
END
$$;
