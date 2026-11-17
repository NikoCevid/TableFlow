-- =============================================================================
-- The platform's product catalogue (A-194, step a). Additive: three new tables
-- that belong to no venue, one nullable column on products, triggers, RLS.
--
-- The catalogue is the platform's alone. Its tables have no venue_id and are
-- not tenant tables: RLS lets a row be seen or written only while the
-- transaction's user is an active platform administrator
-- (tf_is_platform_admin(), which reads app.user_id and is false without it).
-- An owner's or manager's transaction sees no row and writes none, whatever
-- the API does. Nothing here reads or opens any venue's data.
-- =============================================================================

-- The key two names are compared by (A-194): the Croatian name, case and
-- surrounding or repeated spaces ignored, Unicode composed (NFC); diacritics
-- are NOT ignored ("Pića" is not "Pica").
CREATE FUNCTION tf_name_key(p_name text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT lower(normalize(btrim(regexp_replace(p_name, '\s+', ' ', 'g')), NFC))
$$;

-- Fail closed, spelled out: no user in the context is no administrator.
CREATE OR REPLACE FUNCTION tf_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT app_user_id() IS NOT NULL AND EXISTS (
    SELECT 1 FROM users AS u
    WHERE u.id = app_user_id()
      AND u.is_platform_admin
      AND u.status = 'ACTIVE'
      AND u.deleted_at IS NULL
  )
$$;

CREATE TABLE "catalog_categories" (
    "id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "name_norm" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "catalog_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "catalog_images" (
    "id" UUID NOT NULL,
    "storage_path" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "status" "media_status" NOT NULL DEFAULT 'PENDING',
    "rights_note" TEXT,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "catalog_images_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "catalog_items" (
    "id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "name_norm" TEXT NOT NULL,
    "description_i18n" JSONB,
    "image_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "catalog_items_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "products" ADD COLUMN "catalog_item_id" UUID;

-- Indexes (the partial unique ones keep one live name per key).
CREATE UNIQUE INDEX "catalog_categories_name_norm_key" ON "catalog_categories"("name_norm") WHERE deleted_at IS NULL;
CREATE INDEX "catalog_categories_created_by_user_id_idx" ON "catalog_categories"("created_by_user_id");
CREATE UNIQUE INDEX "catalog_images_storage_path_key" ON "catalog_images"("storage_path");
CREATE INDEX "catalog_images_created_by_user_id_idx" ON "catalog_images"("created_by_user_id");
CREATE UNIQUE INDEX "catalog_items_name_norm_key" ON "catalog_items"("name_norm") WHERE deleted_at IS NULL;
CREATE INDEX "catalog_items_category_id_idx" ON "catalog_items"("category_id");
CREATE INDEX "catalog_items_image_id_idx" ON "catalog_items"("image_id");
CREATE INDEX "catalog_items_created_by_user_id_idx" ON "catalog_items"("created_by_user_id");
CREATE INDEX "products_venue_id_catalog_item_id_idx" ON "products"("venue_id", "catalog_item_id") WHERE deleted_at IS NULL;
CREATE INDEX "products_catalog_item_id_idx" ON "products"("catalog_item_id");

-- Foreign keys. A product's origin points at the catalogue, never the other
-- way: the catalogue holds nothing of a venue.
ALTER TABLE "catalog_categories" ADD CONSTRAINT "catalog_categories_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "catalog_images" ADD CONSTRAINT "catalog_images_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "catalog_categories"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_image_id_fkey" FOREIGN KEY ("image_id") REFERENCES "catalog_images"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "catalog_items" ADD CONSTRAINT "catalog_items_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "products" ADD CONSTRAINT "products_catalog_item_id_fkey" FOREIGN KEY ("catalog_item_id") REFERENCES "catalog_items"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Checks.
ALTER TABLE catalog_categories
  ADD CONSTRAINT catalog_categories_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  ADD CONSTRAINT catalog_categories_version_non_negative CHECK (version >= 0);
ALTER TABLE catalog_items
  ADD CONSTRAINT catalog_items_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  ADD CONSTRAINT catalog_items_description_i18n_valid CHECK (description_i18n IS NULL OR tf_is_valid_i18n(description_i18n, 2000)),
  ADD CONSTRAINT catalog_items_version_non_negative CHECK (version >= 0);
ALTER TABLE catalog_images
  ADD CONSTRAINT catalog_images_storage_path_length CHECK (char_length(storage_path) BETWEEN 1 AND 512),
  ADD CONSTRAINT catalog_images_rights_note_length CHECK (rights_note IS NULL OR char_length(btrim(rights_note)) BETWEEN 3 AND 500),
  -- A picture is shown only with the right to show it recorded (A-194).
  ADD CONSTRAINT catalog_images_ready_has_rights CHECK (status <> 'READY' OR (rights_note IS NOT NULL AND content_type = 'image/webp'));

-- name_norm always follows the Croatian name.
CREATE FUNCTION tf_catalog_name_norm() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.name_norm := tf_name_key(NEW.name_i18n ->> 'hr');
  RETURN NEW;
END
$$;
CREATE TRIGGER catalog_categories_name_norm BEFORE INSERT OR UPDATE ON catalog_categories
  FOR EACH ROW EXECUTE FUNCTION tf_catalog_name_norm();
CREATE TRIGGER catalog_items_name_norm BEFORE INSERT OR UPDATE ON catalog_items
  FOR EACH ROW EXECUTE FUNCTION tf_catalog_name_norm();

CREATE TRIGGER catalog_categories_set_updated_at BEFORE UPDATE ON catalog_categories
  FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at();
CREATE TRIGGER catalog_items_set_updated_at BEFORE UPDATE ON catalog_items
  FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at();
CREATE TRIGGER catalog_images_set_updated_at BEFORE UPDATE ON catalog_images
  FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at();

-- An image starts as an upload, only moves forward, and once READY its file
-- never changes (as media_assets).
CREATE FUNCTION tf_catalog_images_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'a catalogue image is created as a PENDING upload'
        USING ERRCODE = 'TF011', TABLE = 'catalog_images';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable catalogue image column changed'
      USING ERRCODE = 'TF002', TABLE = 'catalog_images';
  END IF;
  IF OLD.status <> 'PENDING' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'the status of a processed catalogue image is final'
      USING ERRCODE = 'TF002', TABLE = 'catalog_images', COLUMN = 'status';
  END IF;
  IF OLD.status = 'READY'
     AND (NEW.storage_path IS DISTINCT FROM OLD.storage_path
          OR NEW.content_type IS DISTINCT FROM OLD.content_type
          OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
          OR NEW.rights_note IS DISTINCT FROM OLD.rights_note) THEN
    RAISE EXCEPTION 'a READY catalogue image is immutable'
      USING ERRCODE = 'TF002', TABLE = 'catalog_images';
  END IF;
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    RAISE EXCEPTION 'a deleted catalogue image cannot be restored'
      USING ERRCODE = 'TF002', TABLE = 'catalog_images', COLUMN = 'deleted_at';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER catalog_images_guard BEFORE INSERT OR UPDATE ON catalog_images
  FOR EACH ROW EXECUTE FUNCTION tf_catalog_images_guard();

-- An item shows only a READY, undeleted image.
CREATE FUNCTION tf_catalog_items_check_image() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.image_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM catalog_images AS i
     WHERE i.id = NEW.image_id AND i.status = 'READY' AND i.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'a catalogue item shows only a READY image'
      USING ERRCODE = 'TF009', TABLE = 'catalog_items', COLUMN = 'image_id';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER catalog_items_check_image BEFORE INSERT OR UPDATE OF image_id ON catalog_items
  FOR EACH ROW EXECUTE FUNCTION tf_catalog_items_check_image();

-- A product's origin is set when the product is made and never changes.
CREATE FUNCTION tf_products_catalog_origin_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.catalog_item_id IS DISTINCT FROM OLD.catalog_item_id THEN
    RAISE EXCEPTION 'catalog_item_id of products is immutable'
      USING ERRCODE = 'TF002', TABLE = 'products', COLUMN = 'catalog_item_id';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER products_catalog_origin_immutable BEFORE UPDATE OF catalog_item_id ON products
  FOR EACH ROW EXECUTE FUNCTION tf_products_catalog_origin_immutable();

-- RLS: the platform's alone. (SELECT ...) runs once per statement.
ALTER TABLE catalog_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON catalog_categories FOR ALL
  USING ((SELECT tf_is_platform_admin())) WITH CHECK ((SELECT tf_is_platform_admin()));
CREATE POLICY platform_only ON catalog_images FOR ALL
  USING ((SELECT tf_is_platform_admin())) WITH CHECK ((SELECT tf_is_platform_admin()));
CREATE POLICY platform_only ON catalog_items FOR ALL
  USING ((SELECT tf_is_platform_admin())) WITH CHECK ((SELECT tf_is_platform_admin()));

-- Never deleted (soft delete only). The worker gets nothing.
REVOKE ALL ON catalog_categories, catalog_images, catalog_items FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON catalog_categories, catalog_images, catalog_items TO tableflow_app;
-- The policies call it as the querying role.
GRANT EXECUTE ON FUNCTION tf_is_platform_admin() TO tableflow_app;
REVOKE ALL ON FUNCTION tf_catalog_name_norm() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_catalog_images_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_catalog_items_check_image() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_products_catalog_origin_immutable() FROM PUBLIC;
