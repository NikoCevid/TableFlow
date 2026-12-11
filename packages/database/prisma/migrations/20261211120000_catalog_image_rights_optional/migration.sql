-- =============================================================================
-- A-220, EXPAND step (forward only): a catalogue picture no longer needs
-- `rights_note`. The column was already nullable and without a default; what
-- made it required was this CHECK, for a READY picture. Its other half, that a
-- READY picture is WebP, stays, as a constraint of its own.
--
-- No row is written: the column and every value in it stay as they are. The
-- length CHECK (it allows NULL) and the trigger tf_catalog_images_guard (a
-- READY picture never changes, its note included) stay too.
-- =============================================================================

ALTER TABLE catalog_images
  DROP CONSTRAINT catalog_images_ready_has_rights,
  ADD CONSTRAINT catalog_images_ready_is_webp CHECK (status <> 'READY' OR content_type = 'image/webp');
