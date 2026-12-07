-- A-213 B15: the guest is asked whether they are in the café before ordering.
--
-- A setting of the venue, OFF by default, that only the platform turns on
-- (venue.update): the venue's own position and a radius (default 150 m,
-- 50–1000). With it on, a guest session may order only after the server has
-- checked, once, that the guest's phone is within the radius, or after staff
-- let it through by hand.
--
-- The guest's position is NEVER stored: the server computes the distance and
-- keeps only the outcome (INSIDE, OUTSIDE, REFUSED, UNAVAILABLE, or
-- STAFF_ALLOWED) and when it was decided. There is no column a position could
-- go into.
--
-- Forward only and additive: four venue columns with defaults or NULL, two
-- nullable session columns, CHECKs every row already there passes.

CREATE TYPE "location_outcome" AS ENUM ('INSIDE', 'OUTSIDE', 'REFUSED', 'UNAVAILABLE', 'STAFF_ALLOWED');

-- 1. The venue's setting. Last columns of venues (column order follows the
-- migrations).
ALTER TABLE "venues"
  ADD COLUMN "location_check" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "latitude" DOUBLE PRECISION,
  ADD COLUMN "longitude" DOUBLE PRECISION,
  ADD COLUMN "location_radius_m" INTEGER NOT NULL DEFAULT 150;

ALTER TABLE venues
  ADD CONSTRAINT venues_latitude_range CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  ADD CONSTRAINT venues_longitude_range CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  ADD CONSTRAINT venues_position_complete CHECK ((latitude IS NULL) = (longitude IS NULL)),
  ADD CONSTRAINT venues_location_radius_range CHECK (location_radius_m BETWEEN 50 AND 1000),
  -- The check needs the venue's position: on, without one, nobody could order.
  ADD CONSTRAINT venues_location_check_needs_position CHECK (NOT location_check OR latitude IS NOT NULL);

-- The platform changes them through the application (venue.update).
GRANT UPDATE (location_check, latitude, longitude, location_radius_m) ON venues TO tableflow_app;

-- 2. The outcome of a session's check, never a position. guest_sessions is
-- granted table-wide to the runtime role, so the columns need no grant.
ALTER TABLE "guest_sessions"
  ADD COLUMN "location_outcome" "location_outcome",
  ADD COLUMN "location_checked_at" TIMESTAMPTZ(3);

ALTER TABLE guest_sessions
  ADD CONSTRAINT guest_sessions_location_decided
    CHECK ((location_outcome IS NULL) = (location_checked_at IS NULL));
