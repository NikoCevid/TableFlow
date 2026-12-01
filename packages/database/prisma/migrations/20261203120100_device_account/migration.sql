-- =============================================================================
-- A-205 phase 2e: the device account (Q-22).
--
-- 1. `venue_devices`: a kitchen tablet bound to one venue and one station
--    (KITCHEN in phase 2). Neither a user nor a member. Its session is a
--    cookie; only the cookie's SHA-256 is stored, it lasts at most 90 days,
--    and revoking the device removes it at once (and for good).
-- 2. `device_pairings`: a one-time link, 10 minutes, only its SHA-256 stored,
--    consumed atomically by device_consume_pairing(): of two scans exactly
--    one pairs the device.
-- 3. The device as an actor: `actor_device_id` on the status history and the
--    audit log (actor_type DEVICE).
-- 4. A security e-mail to the venue's OWNERs and MANAGERs on every pairing
--    and revocation (A-204): notify_venue_managers().
-- Additive: no existing row changes.
-- =============================================================================

ALTER TABLE "audit_logs" ADD COLUMN "actor_device_id" UUID;
ALTER TABLE "order_status_history" ADD COLUMN "actor_device_id" UUID;

CREATE TABLE "venue_devices" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "station" "station" NOT NULL DEFAULT 'KITCHEN',
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paired_at" TIMESTAMPTZ(3),
    "session_token_hash" CHAR(64),
    "session_expires_at" TIMESTAMPTZ(3),
    "last_seen_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_user_id" UUID,
    CONSTRAINT "venue_devices_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "device_pairings" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "device_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "device_pairings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "venue_devices_session_token_hash_key" ON "venue_devices"("session_token_hash");
CREATE INDEX "venue_devices_venue_id_created_at_idx" ON "venue_devices"("venue_id", "created_at");
CREATE INDEX "venue_devices_created_by_user_id_idx" ON "venue_devices"("created_by_user_id");
CREATE INDEX "venue_devices_revoked_by_user_id_idx" ON "venue_devices"("revoked_by_user_id");
CREATE UNIQUE INDEX "venue_devices_venue_id_id_key" ON "venue_devices"("venue_id", "id");
CREATE UNIQUE INDEX "device_pairings_token_hash_key" ON "device_pairings"("token_hash");
CREATE INDEX "device_pairings_venue_id_device_id_idx" ON "device_pairings"("venue_id", "device_id");
CREATE INDEX "device_pairings_created_by_user_id_idx" ON "device_pairings"("created_by_user_id");
CREATE INDEX "audit_logs_venue_id_actor_device_id_idx" ON "audit_logs"("venue_id", "actor_device_id");
CREATE INDEX "order_status_history_venue_id_actor_device_id_idx" ON "order_status_history"("venue_id", "actor_device_id");

ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_venue_id_actor_device_id_fkey" FOREIGN KEY ("venue_id", "actor_device_id") REFERENCES "venue_devices"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_venue_id_actor_device_id_fkey" FOREIGN KEY ("venue_id", "actor_device_id") REFERENCES "venue_devices"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "venue_devices" ADD CONSTRAINT "venue_devices_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "venue_devices" ADD CONSTRAINT "venue_devices_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "venue_devices" ADD CONSTRAINT "venue_devices_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "device_pairings" ADD CONSTRAINT "device_pairings_venue_id_device_id_fkey" FOREIGN KEY ("venue_id", "device_id") REFERENCES "venue_devices"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "device_pairings" ADD CONSTRAINT "device_pairings_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---- what a device row may be ------------------------------------------------

ALTER TABLE venue_devices
  -- Phase 2: the kitchen only.
  ADD CONSTRAINT venue_devices_station_kitchen CHECK (station = 'KITCHEN'),
  ADD CONSTRAINT venue_devices_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  ADD CONSTRAINT venue_devices_session_hash_format
    CHECK (session_token_hash IS NULL OR session_token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT venue_devices_session_complete
    CHECK ((session_token_hash IS NULL) = (session_expires_at IS NULL)),
  -- A session exists only through a pairing (the runtime role cannot set paired_at).
  ADD CONSTRAINT venue_devices_session_needs_pairing
    CHECK (session_token_hash IS NULL OR paired_at IS NOT NULL),
  ADD CONSTRAINT venue_devices_session_at_most_90_days
    CHECK (session_expires_at IS NULL OR session_expires_at <= paired_at + interval '90 days'),
  -- Revoked: no session, and who revoked it is known.
  ADD CONSTRAINT venue_devices_revoked_has_no_session
    CHECK (revoked_at IS NULL OR session_token_hash IS NULL),
  ADD CONSTRAINT venue_devices_revoked_by
    CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL));

ALTER TABLE device_pairings
  ADD CONSTRAINT device_pairings_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT device_pairings_ten_minutes
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes');

-- A revocation is for good: it is never undone, and a paired device never gets a second session.
CREATE FUNCTION tf_venue_devices_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND (
       NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
    OR NEW.revoked_by_user_id IS DISTINCT FROM OLD.revoked_by_user_id) THEN
    RAISE EXCEPTION 'a revoked device stays revoked'
      USING ERRCODE = 'TF002', TABLE = 'venue_devices', COLUMN = 'revoked_at';
  END IF;
  IF NEW.session_token_hash IS NOT NULL
     AND NEW.session_token_hash IS DISTINCT FROM OLD.session_token_hash
     AND OLD.paired_at IS NOT NULL THEN
    RAISE EXCEPTION 'a device is paired once'
      USING ERRCODE = 'TF002', TABLE = 'venue_devices', COLUMN = 'session_token_hash';
  END IF;
  IF NEW.paired_at IS DISTINCT FROM OLD.paired_at AND OLD.paired_at IS NOT NULL THEN
    RAISE EXCEPTION 'a device is paired once'
      USING ERRCODE = 'TF002', TABLE = 'venue_devices', COLUMN = 'paired_at';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tf_venue_devices_guard() FROM PUBLIC;
CREATE TRIGGER venue_devices_guard BEFORE UPDATE ON venue_devices
  FOR EACH ROW EXECUTE FUNCTION tf_venue_devices_guard();
CREATE TRIGGER venue_devices_venue_immutable BEFORE UPDATE OF venue_id ON venue_devices
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change();
CREATE TRIGGER device_pairings_venue_immutable BEFORE UPDATE OF venue_id ON device_pairings
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change();

-- ---- the device as an actor ------------------------------------------------------

ALTER TABLE order_status_history DROP CONSTRAINT order_status_history_actor_consistent;
ALTER TABLE order_status_history
  ADD CONSTRAINT order_status_history_actor_consistent CHECK (
    (actor_type IN ('STAFF', 'PLATFORM') AND actor_user_id IS NOT NULL
       AND actor_guest_session_id IS NULL AND actor_device_id IS NULL)
    OR (actor_type = 'GUEST' AND actor_guest_session_id IS NOT NULL
       AND actor_user_id IS NULL AND actor_device_id IS NULL)
    OR (actor_type = 'SYSTEM' AND actor_user_id IS NULL
       AND actor_guest_session_id IS NULL AND actor_device_id IS NULL)
    OR (actor_type = 'DEVICE' AND actor_device_id IS NOT NULL
       AND actor_user_id IS NULL AND actor_guest_session_id IS NULL)
  );

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_device_actor CHECK (
    (actor_type = 'DEVICE') = (actor_device_id IS NOT NULL)
    AND (actor_type <> 'DEVICE' OR actor_user_id IS NULL)
  );

-- ---- tenant isolation ------------------------------------------------------------

ALTER TABLE venue_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_pairings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON venue_devices FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON device_pairings FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));

REVOKE ALL ON venue_devices, device_pairings FROM PUBLIC;
-- The runtime role lists devices, creates them, notes when one was last seen and
-- revokes one (clearing its session). It never sets a session or a pairing time:
-- device_consume_pairing() does.
GRANT SELECT, INSERT ON venue_devices TO tableflow_app;
GRANT UPDATE (last_seen_at, revoked_at, revoked_by_user_id, session_token_hash, session_expires_at)
  ON venue_devices TO tableflow_app;
-- A pairing is created and read; only device_consume_pairing() marks it used.
GRANT SELECT, INSERT ON device_pairings TO tableflow_app;

-- ---- pairing and the device's session (no context exists yet) ---------------------

-- Consumes a pairing link once and gives its device a session, atomically: the
-- UPDATE takes the pairing's row lock, so of two scans exactly one finds it
-- unused. A device that was revoked, already paired, or whose venue is not
-- active gets nothing (the link is used up all the same).
CREATE FUNCTION device_consume_pairing(
  p_token_hash text,
  p_session_hash text,
  p_now timestamptz,
  p_session_expires_at timestamptz
)
RETURNS TABLE (device_id uuid, venue_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH used AS (
    UPDATE device_pairings AS p
       SET used_at = p_now
     WHERE p_token_hash ~ '^[0-9a-f]{64}$'
       AND p.token_hash = p_token_hash::bpchar
       AND p.used_at IS NULL
       AND p.expires_at > p_now
    RETURNING p.venue_id, p.device_id
  )
  UPDATE venue_devices AS d
     SET paired_at = p_now,
         session_token_hash = p_session_hash::bpchar,
         session_expires_at = p_session_expires_at,
         last_seen_at = p_now
    FROM used, venues AS v
   WHERE d.venue_id = used.venue_id AND d.id = used.device_id
     AND d.revoked_at IS NULL AND d.paired_at IS NULL
     AND v.id = d.venue_id AND v.status = 'ACTIVE'
     AND p_session_hash ~ '^[0-9a-f]{64}$'
     AND p_session_expires_at <= p_now + interval '90 days'
  RETURNING d.id, d.venue_id
$$;

-- Resolves a device's session cookie (SHA-256 hex). A revoked device has no session.
CREATE FUNCTION device_resolve_session(p_token_hash text)
RETURNS TABLE (
  device_id uuid,
  venue_id uuid,
  name text,
  station station,
  session_expires_at timestamptz,
  last_seen_at timestamptz,
  venue_status venue_status,
  venue_name text,
  venue_timezone text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT d.id, d.venue_id, d.name, d.station, d.session_expires_at, d.last_seen_at,
         v.status, v.name, v.timezone
    FROM venue_devices AS d
    JOIN venues AS v ON v.id = d.venue_id
   WHERE p_token_hash ~ '^[0-9a-f]{64}$'
     AND d.session_token_hash = p_token_hash::bpchar
     AND d.revoked_at IS NULL
$$;

-- A-204: a security e-mail to every active OWNER and MANAGER of the venue on a
-- device's pairing or revocation. Only for the venue of the caller's context.
CREATE FUNCTION notify_venue_managers(
  p_venue_id uuid,
  p_kind text,
  p_device text,
  p_occurred_at timestamptz
)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  written integer;
BEGIN
  IF p_venue_id IS NULL OR p_venue_id IS DISTINCT FROM app_venue_id() THEN
    RAISE EXCEPTION 'notify_venue_managers: not this venue' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('DEVICE_PAIRED', 'DEVICE_REVOKED') THEN
    RAISE EXCEPTION 'notify_venue_managers: not a device notice' USING ERRCODE = '22023';
  END IF;
  INSERT INTO security_notifications (id, user_id, kind, device, occurred_at)
  SELECT tf_uuidv7(), m.user_id, p_kind, p_device, p_occurred_at
    FROM venue_members AS m
   WHERE m.venue_id = p_venue_id AND m.status = 'ACTIVE' AND m.deleted_at IS NULL
     AND m.role IN ('OWNER', 'MANAGER');
  GET DIAGNOSTICS written = ROW_COUNT;
  RETURN written;
END
$$;

ALTER TABLE security_notifications DROP CONSTRAINT security_notifications_kind_valid;
ALTER TABLE security_notifications
  ADD CONSTRAINT security_notifications_kind_valid CHECK (kind IN (
    'NEW_DEVICE', 'PASSWORD_CHANGED', 'MFA_ENABLED', 'MFA_DISABLED',
    'DEVICE_PAIRED', 'DEVICE_REVOKED'
  ));

REVOKE ALL ON FUNCTION device_consume_pairing(text, text, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION device_resolve_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION notify_venue_managers(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION device_consume_pairing(text, text, timestamptz, timestamptz) TO tableflow_app;
GRANT EXECUTE ON FUNCTION device_resolve_session(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION notify_venue_managers(uuid, text, text, timestamptz) TO tableflow_app;
