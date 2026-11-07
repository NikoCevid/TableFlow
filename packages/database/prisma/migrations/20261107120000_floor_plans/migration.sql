-- =============================================================================
-- Floor plans (A-183): the spaces of a venue and their layouts.
--
--   floor_plans                 one space ("Unutra", "Terasa"), LOCKED or UNLOCKED
--   floor_plan_revisions        a layout as a JSON document: one draft at most,
--                               and the published versions, which never change
--   floor_plan_revision_tables  the real tables a revision places
--
-- Additive: nothing existing changes, and a venue without a floor plan works as
-- before. The document is validated by the API (packages/validation); the
-- database guards its shape and size, and the tables through the foreign key.
-- =============================================================================

CREATE TYPE "floor_plan_state" AS ENUM ('LOCKED', 'UNLOCKED');
CREATE TYPE "floor_plan_revision_kind" AS ENUM ('DRAFT', 'PUBLISHED');

CREATE TABLE "floor_plans" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "state" "floor_plan_state" NOT NULL DEFAULT 'UNLOCKED',
    "published_number" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "floor_plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "floor_plans_name_check" CHECK (char_length(name) BETWEEN 1 AND 80),
    CONSTRAINT "floor_plans_sort_order_check" CHECK (sort_order BETWEEN 0 AND 10000),
    CONSTRAINT "floor_plans_version_check" CHECK (version >= 0),
    CONSTRAINT "floor_plans_published_number_check" CHECK (published_number IS NULL OR published_number >= 1),
    -- A locked plan shows its published layout, so it must have one.
    CONSTRAINT "floor_plans_locked_published_check" CHECK (state = 'UNLOCKED' OR published_number IS NOT NULL)
);

CREATE UNIQUE INDEX "floor_plans_venue_id_id_key" ON "floor_plans"("venue_id", "id");
CREATE UNIQUE INDEX "floor_plans_venue_id_name_key" ON "floor_plans"("venue_id", "name")
  WHERE (deleted_at IS NULL);

CREATE TABLE "floor_plan_revisions" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "floor_plan_id" UUID NOT NULL,
    "kind" "floor_plan_revision_kind" NOT NULL,
    "number" INTEGER,
    "document" JSONB NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "floor_plan_revisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "floor_plan_revisions_number_check" CHECK (
      (kind = 'DRAFT' AND number IS NULL)
      OR (kind = 'PUBLISHED' AND number IS NOT NULL AND number >= 1)),
    CONSTRAINT "floor_plan_revisions_document_check" CHECK (
      jsonb_typeof(document) = 'object' AND octet_length(document::text) <= 200000)
);

CREATE UNIQUE INDEX "floor_plan_revisions_venue_id_id_key" ON "floor_plan_revisions"("venue_id", "id");
CREATE UNIQUE INDEX "floor_plan_revisions_floor_plan_id_number_key" ON "floor_plan_revisions"("floor_plan_id", "number");
CREATE UNIQUE INDEX "floor_plan_revisions_floor_plan_id_key" ON "floor_plan_revisions"("floor_plan_id")
  WHERE (kind = 'DRAFT'::floor_plan_revision_kind);
CREATE INDEX "floor_plan_revisions_venue_id_floor_plan_id_idx" ON "floor_plan_revisions"("venue_id", "floor_plan_id");
CREATE INDEX "floor_plan_revisions_created_by_user_id_idx" ON "floor_plan_revisions"("created_by_user_id");

CREATE TABLE "floor_plan_revision_tables" (
    "venue_id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "element_id" UUID NOT NULL,

    CONSTRAINT "floor_plan_revision_tables_pkey" PRIMARY KEY ("revision_id", "table_id")
);

CREATE INDEX "floor_plan_revision_tables_venue_id_revision_id_idx" ON "floor_plan_revision_tables"("venue_id", "revision_id");
CREATE INDEX "floor_plan_revision_tables_venue_id_table_id_idx" ON "floor_plan_revision_tables"("venue_id", "table_id");

ALTER TABLE "floor_plans" ADD CONSTRAINT "floor_plans_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "floor_plan_revisions" ADD CONSTRAINT "floor_plan_revisions_venue_id_floor_plan_id_fkey"
  FOREIGN KEY ("venue_id", "floor_plan_id") REFERENCES "floor_plans"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "floor_plan_revisions" ADD CONSTRAINT "floor_plan_revisions_created_by_user_id_fkey"
  FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "floor_plan_revision_tables" ADD CONSTRAINT "floor_plan_revision_tables_venue_id_revision_id_fkey"
  FOREIGN KEY ("venue_id", "revision_id") REFERENCES "floor_plan_revisions"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "floor_plan_revision_tables" ADD CONSTRAINT "floor_plan_revision_tables_venue_id_table_id_fkey"
  FOREIGN KEY ("venue_id", "table_id") REFERENCES "tables"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- updated_at and the immutable venue_id, as on every tenant table.
CREATE TRIGGER floor_plans_set_updated_at BEFORE UPDATE ON floor_plans
  FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at();
CREATE TRIGGER floor_plan_revisions_set_updated_at BEFORE UPDATE ON floor_plan_revisions
  FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at();
CREATE TRIGGER floor_plans_venue_immutable BEFORE UPDATE OF venue_id ON floor_plans
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change();
CREATE TRIGGER floor_plan_revisions_venue_immutable BEFORE UPDATE OF venue_id ON floor_plan_revisions
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change();

-- A published version never changes and never goes away; a draft stays a draft.
CREATE FUNCTION tf_floor_plan_revision_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.kind = 'PUBLISHED' THEN
    RAISE EXCEPTION 'a published floor plan revision is immutable: % is not allowed', TG_OP
      USING ERRCODE = 'TF001', TABLE = TG_TABLE_NAME;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.number IS NOT NULL OR NEW.floor_plan_id <> OLD.floor_plan_id THEN
    RAISE EXCEPTION 'a draft cannot become a published revision or move to another floor plan'
      USING ERRCODE = 'TF001', TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER floor_plan_revisions_guard BEFORE UPDATE OR DELETE ON floor_plan_revisions
  FOR EACH ROW EXECUTE FUNCTION tf_floor_plan_revision_guard();

-- The tables of a revision are written once; only those of a draft can be removed.
CREATE TRIGGER floor_plan_revision_tables_no_update BEFORE UPDATE ON floor_plan_revision_tables
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_mutation();

CREATE FUNCTION tf_floor_plan_revision_table_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM floor_plan_revisions AS r WHERE r.id = OLD.revision_id AND r.kind = 'PUBLISHED') THEN
    RAISE EXCEPTION 'a published floor plan revision is immutable: % is not allowed', TG_OP
      USING ERRCODE = 'TF001', TABLE = TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER floor_plan_revision_tables_guard BEFORE DELETE ON floor_plan_revision_tables
  FOR EACH ROW EXECUTE FUNCTION tf_floor_plan_revision_table_guard();

-- Row Level Security, as on every tenant table.
ALTER TABLE floor_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE floor_plan_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE floor_plan_revision_tables ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON floor_plans FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON floor_plan_revisions FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON floor_plan_revision_tables FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));

REVOKE ALL ON floor_plans, floor_plan_revisions, floor_plan_revision_tables FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON floor_plans TO tableflow_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON floor_plan_revisions TO tableflow_app;
GRANT SELECT, INSERT, DELETE ON floor_plan_revision_tables TO tableflow_app;
