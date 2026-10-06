-- =============================================================================
-- Phase 4: menu and media.
--
-- No table, column, index or enum changes (schema.prisma is untouched).
-- Integrity that Prisma cannot model:
--
--   1. A media asset has a one-way life (PENDING -> READY | REJECTED), starting
--      at PENDING, and a READY asset is immutable: what a product shows can
--      never be swapped behind its back. Its storage key is DERIVED from its
--      venue and id, so a row can never point at another venue's object (the
--      object storage is the one place Row Level Security does not reach).
--   2. A product may only show an image that is READY and not deleted, and an
--      image that a live product shows cannot be deleted.
--   3. A modifier never moves to another group.
-- =============================================================================

-- A READY image has known dimensions (they are measured when it is processed).
ALTER TABLE media_assets
  ADD CONSTRAINT media_assets_ready_has_dimensions CHECK (
    status <> 'READY' OR (width IS NOT NULL AND height IS NOT NULL)
  );

-- A READY image is always the WebP this system encoded.
ALTER TABLE media_assets
  ADD CONSTRAINT media_assets_ready_is_webp CHECK (
    status <> 'READY' OR content_type = 'image/webp'
  );

-- The storage key is a function of (status, venue, id) and nothing else:
--   not yet processed:  uploads/venues/<venue>/<id>          (never served)
--   READY:              venues/<venue>/media/<id>.webp
-- Mirrors pendingUploadKey() and mediaKey() in the API's storage port.
ALTER TABLE media_assets
  ADD CONSTRAINT media_assets_storage_key_bound CHECK (
    storage_key = CASE
      WHEN status = 'READY' THEN 'venues/' || venue_id::text || '/media/' || id::text || '.webp'
      ELSE 'uploads/venues/' || venue_id::text || '/' || id::text
    END
  );

-- -----------------------------------------------------------------------------
-- 1 + 2b. media_assets
-- -----------------------------------------------------------------------------

-- Every asset starts as an announced upload; READY is reached only through
-- the transition below, never by an INSERT.
CREATE FUNCTION tf_media_assets_before_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status <> 'PENDING'
     OR NEW.deleted_at IS NOT NULL
     OR NEW.width IS NOT NULL
     OR NEW.height IS NOT NULL THEN
    RAISE EXCEPTION 'a media asset is created as a PENDING upload'
      USING ERRCODE = 'TF011', TABLE = 'media_assets';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER media_assets_before_insert
  BEFORE INSERT ON media_assets
  FOR EACH ROW EXECUTE FUNCTION tf_media_assets_before_insert();

-- Reads `products`, therefore pins its search_path.
CREATE FUNCTION tf_media_assets_before_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
    RAISE EXCEPTION 'immutable media asset column changed'
      USING ERRCODE = 'TF002', TABLE = 'media_assets';
  END IF;

  -- PENDING is the only state that can change. READY and REJECTED are final.
  IF OLD.status <> 'PENDING' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'the status of a processed media asset is final'
      USING ERRCODE = 'TF002', TABLE = 'media_assets', COLUMN = 'status';
  END IF;

  -- The stored object of a READY asset is what it is.
  IF OLD.status = 'READY'
     AND (NEW.storage_key IS DISTINCT FROM OLD.storage_key
          OR NEW.content_type IS DISTINCT FROM OLD.content_type
          OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
          OR NEW.width IS DISTINCT FROM OLD.width
          OR NEW.height IS DISTINCT FROM OLD.height) THEN
    RAISE EXCEPTION 'a READY media asset is immutable'
      USING ERRCODE = 'TF002', TABLE = 'media_assets';
  END IF;

  -- A deletion is final too.
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'a deleted media asset cannot be restored'
      USING ERRCODE = 'TF002', TABLE = 'media_assets', COLUMN = 'deleted_at';
  END IF;

  -- An image that a live product shows cannot be deleted. The row is already
  -- locked by this UPDATE; tf_products_check_image() takes a conflicting lock
  -- on it, so an attachment and a deletion cannot both succeed.
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
     AND EXISTS (
       SELECT 1 FROM products AS p
       WHERE p.venue_id = NEW.venue_id AND p.image_id = NEW.id AND p.deleted_at IS NULL
     ) THEN
    RAISE EXCEPTION 'the media asset is used by a product'
      USING ERRCODE = 'TF010', TABLE = 'media_assets';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER media_assets_before_update
  BEFORE UPDATE ON media_assets
  FOR EACH ROW EXECUTE FUNCTION tf_media_assets_before_update();

-- -----------------------------------------------------------------------------
-- 2a. products.image_id
-- -----------------------------------------------------------------------------

-- Reads `media_assets`, therefore pins its search_path. FOR SHARE: waits for a
-- deletion of the asset that is in flight and blocks one until this
-- transaction ends.
CREATE FUNCTION tf_products_check_image() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status media_status;
  v_deleted_at timestamptz;
BEGIN
  IF NEW.image_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Checked when the image changes, and when a deleted product comes back
  -- (its image may have been deleted while nothing showed it).
  IF TG_OP = 'UPDATE'
     AND NEW.image_id IS NOT DISTINCT FROM OLD.image_id
     AND NOT (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
    RETURN NEW;
  END IF;

  SELECT m.status, m.deleted_at INTO v_status, v_deleted_at
  FROM media_assets AS m
  WHERE m.venue_id = NEW.venue_id AND m.id = NEW.image_id
  FOR SHARE;

  -- NOT FOUND is left to the foreign key (it reports the right error).
  IF FOUND AND (v_status <> 'READY' OR v_deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a product image must be a READY media asset that is not deleted'
      USING ERRCODE = 'TF009', TABLE = 'products', COLUMN = 'image_id';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER products_check_image
  BEFORE INSERT OR UPDATE OF image_id, deleted_at ON products
  FOR EACH ROW EXECUTE FUNCTION tf_products_check_image();

-- -----------------------------------------------------------------------------
-- 3. modifiers.group_id
-- -----------------------------------------------------------------------------

CREATE FUNCTION tf_prevent_group_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.group_id IS DISTINCT FROM OLD.group_id THEN
    RAISE EXCEPTION 'a modifier cannot move to another group'
      USING ERRCODE = 'TF002', TABLE = 'modifiers', COLUMN = 'group_id';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER modifiers_prevent_group_change
  BEFORE UPDATE OF group_id ON modifiers
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_group_change();
