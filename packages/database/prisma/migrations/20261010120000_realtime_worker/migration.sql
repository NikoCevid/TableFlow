-- =============================================================================
-- Phase 6: realtime delivery and the background worker.
--
--   1. order_escalations: an order nobody acknowledged in time is escalated
--      ONCE (append-only, tenant table with RLS).
--   2. A partial index for the escalation scan.
--   3. tf_uuidv7(): UUIDv7 generated inside the database, for the few rows the
--      worker functions insert themselves (outbox events of escalations).
--   4. worker_* SECURITY DEFINER functions: the ONLY thing the worker role
--      (tableflow_worker) may do. The worker must act across venues (relay
--      every venue's events, escalate every venue's orders, purge expired
--      data), which Row Level Security rightly forbids to any role. Instead of
--      a role that bypasses RLS, each cross-venue operation is one narrow,
--      reviewed function; the worker role has no table privileges at all.
--      Time is the database's: no function takes a "now" from the caller, so
--      a leaked worker credential cannot move a cut-off (purge everything,
--      escalate everything) and a skewed worker clock changes nothing.
--
-- The role tableflow_worker is infrastructure (infrastructure/postgres/init),
-- like tableflow_app; this migration fails if it does not exist.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. order_escalations
-- -----------------------------------------------------------------------------

CREATE TABLE "order_escalations" (
    "order_id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "escalated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "order_escalations_pkey" PRIMARY KEY ("order_id")
);

CREATE UNIQUE INDEX "order_escalations_venue_id_order_id_key" ON "order_escalations"("venue_id", "order_id");
CREATE INDEX "order_escalations_venue_id_escalated_at_idx" ON "order_escalations"("venue_id", "escalated_at");

ALTER TABLE "order_escalations" ADD CONSTRAINT "order_escalations_venue_id_order_id_fkey"
  FOREIGN KEY ("venue_id", "order_id") REFERENCES "orders"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE order_escalations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_escalations FOR ALL
  USING (venue_id = (SELECT app_venue_id()))
  WITH CHECK (venue_id = (SELECT app_venue_id()));

CREATE TRIGGER order_escalations_append_only
  BEFORE UPDATE OR DELETE ON order_escalations
  FOR EACH ROW EXECUTE FUNCTION tf_prevent_mutation();
CREATE TRIGGER order_escalations_no_truncate
  BEFORE TRUNCATE ON order_escalations
  FOR EACH STATEMENT EXECUTE FUNCTION tf_prevent_mutation();

-- The API reads escalations (shown on the order); only the worker writes them.
REVOKE ALL ON order_escalations FROM PUBLIC;
GRANT SELECT ON order_escalations TO tableflow_app;

-- -----------------------------------------------------------------------------
-- 2. The escalation scan: orders nobody has acknowledged. (Almost all of them
--    are open: acknowledging is what staff do first. The status is filtered in
--    the query; a simple predicate keeps schema.prisma and the database equal.)
-- -----------------------------------------------------------------------------

CREATE INDEX "orders_unacknowledged_created_at_idx" ON "orders"("created_at")
  WHERE acknowledged_at IS NULL;

-- -----------------------------------------------------------------------------
-- 3. UUIDv7 in SQL: 48-bit Unix milliseconds, version 7, RFC 4122 variant,
--    random rest (gen_random_uuid() already carries the variant bits; the
--    version nibble is turned from 0100 into 0111 by setting bits 52 and 53).
-- -----------------------------------------------------------------------------

CREATE FUNCTION tf_uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(uuid_send(gen_random_uuid())
                placing substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
                FROM 1 FOR 6),
        52, 1),
      53, 1),
    'hex')::uuid
$$;

REVOKE ALL ON FUNCTION tf_uuidv7() FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 4. Worker functions
--
-- Every one: SECURITY DEFINER, search_path pinned with pg_temp last, arguments
-- validated (22023 on nonsense), callable by tableflow_worker ONLY.
-- -----------------------------------------------------------------------------

-- 4.1 Outbox relay: claim a batch of unpublished events.
--
-- Only one relay works at a time: the claim takes a transaction-scoped
-- advisory lock and a second relay simply gets nothing. The rows are locked
-- (FOR UPDATE) until the caller's transaction ends, in which the caller
-- publishes them and calls worker_outbox_mark_published().
--
-- Order: per venue by seq (a venue's events are published in the order they
-- happened); at most p_per_venue per venue per batch, so one busy venue cannot
-- starve the others. seq order is commit order, because next_venue_event_seq()
-- holds the venue's counter row until the transaction ends.
CREATE FUNCTION worker_outbox_claim(p_limit integer, p_per_venue integer)
RETURNS TABLE (
  id uuid,
  venue_id uuid,
  seq bigint,
  type text,
  aggregate_type text,
  aggregate_id uuid,
  payload jsonb,
  created_at timestamptz
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
     OR p_per_venue IS NULL OR p_per_venue NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'worker_outbox_claim: limits must be between 1 and 1000'
      USING ERRCODE = '22023';
  END IF;

  -- 0x7461626c65666c6f = 'tableflo': the relay's lock, held to the end of the transaction.
  IF NOT pg_try_advisory_xact_lock(8386093285548271215) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH ranked AS (
    SELECT e.id AS event_id,
           row_number() OVER (PARTITION BY e.venue_id ORDER BY e.seq) AS position
      FROM outbox_events AS e
     WHERE e.published_at IS NULL
  )
  SELECT e.id, e.venue_id, e.seq, e.type, e.aggregate_type, e.aggregate_id, e.payload, e.created_at
    FROM outbox_events AS e
    JOIN ranked AS r ON r.event_id = e.id
   WHERE r.position <= p_per_venue
     AND e.published_at IS NULL
   -- Round-robin: every venue's first event, then every venue's second, ...
   -- (each venue still gets a prefix of its events, in seq order).
   ORDER BY r.position, e.venue_id, e.seq
   LIMIT p_limit
     FOR UPDATE OF e;
END
$$;

-- 4.2 Marks claimed events as published. Returns how many were marked.
CREATE FUNCTION worker_outbox_mark_published(p_ids uuid[])
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) > 1000 THEN
    RAISE EXCEPTION 'worker_outbox_mark_published: at most 1000 ids'
      USING ERRCODE = '22023';
  END IF;
  UPDATE outbox_events AS e
     SET published_at = now()
   WHERE e.id = ANY (p_ids)
     AND e.published_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

-- 4.3 Escalation of orders nobody acknowledged within the venue's
--     unacknowledged_alert_seconds. Once per order (order_escalations' primary
--     key); each escalation writes an `order.escalated` outbox event for the
--     venue's staff. The order itself is not changed. Returns what it did.
CREATE FUNCTION worker_escalate_unacknowledged_orders(p_limit integer)
RETURNS TABLE (order_id uuid, venue_id uuid, seq bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
  v_seq bigint;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'worker_escalate_unacknowledged_orders: a limit of 1..1000'
      USING ERRCODE = '22023';
  END IF;

  -- By venue, so that counter rows are always locked in the same order.
  FOR r IN
    SELECT o.id, o.venue_id, o.version, o.status
      FROM orders AS o
      JOIN venues AS v ON v.id = o.venue_id
     WHERE o.acknowledged_at IS NULL
       AND o.status NOT IN ('DELIVERED', 'CANCELLED')
       AND v.status = 'ACTIVE'
       AND o.created_at <= now() - make_interval(secs => v.unacknowledged_alert_seconds)
       AND NOT EXISTS (SELECT 1 FROM order_escalations AS x WHERE x.order_id = o.id)
     ORDER BY o.venue_id, o.created_at, o.id
     LIMIT p_limit
     -- An order being acknowledged right now is skipped; one acknowledged
     -- while we waited is re-checked against its new row (acknowledged_at).
       FOR NO KEY UPDATE OF o SKIP LOCKED
  LOOP
    INSERT INTO order_escalations (order_id, venue_id, escalated_at)
    VALUES (r.id, r.venue_id, now())
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
      v_seq := next_venue_event_seq(r.venue_id);
      INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload, created_at)
      VALUES (tf_uuidv7(), r.venue_id, v_seq, 'order.escalated', 'order', r.id,
              jsonb_build_object('version', r.version, 'status', r.status::text), now());
      order_id := r.id;
      venue_id := r.venue_id;
      seq := v_seq;
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;

-- 4.4 Retention of guest sessions (GDPR: data minimisation; the period itself
--     is EXTERNAL VALIDATION REQUIRED and passed in by the worker's
--     configuration). A session that ended more than p_retention_days ago:
--       - is deleted when nothing references it;
--       - otherwise (it placed orders) loses its IP hash; the row stays,
--         because orders and their history reference it (ON DELETE RESTRICT).
--     At most p_batch rows of each kind per call.
CREATE FUNCTION worker_cleanup_guest_sessions(p_retention_days integer, p_batch integer)
RETURNS TABLE (deleted bigint, anonymised bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cutoff timestamptz;
  v_deleted bigint;
  v_anonymised bigint;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 1 AND 3650
     OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'worker_cleanup_guest_sessions: invalid arguments' USING ERRCODE = '22023';
  END IF;
  v_cutoff := now() - make_interval(days => p_retention_days);

  DELETE FROM guest_sessions AS s
   WHERE s.id IN (
     SELECT g.id FROM guest_sessions AS g
      WHERE g.expires_at < v_cutoff
        AND NOT EXISTS (SELECT 1 FROM orders AS o
                         WHERE o.venue_id = g.venue_id AND o.guest_session_id = g.id)
        AND NOT EXISTS (SELECT 1 FROM order_status_history AS h
                         WHERE h.venue_id = g.venue_id AND h.actor_guest_session_id = g.id)
      LIMIT p_batch);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  UPDATE guest_sessions AS s
     SET ip_hash = NULL
   WHERE s.id IN (
     SELECT g.id FROM guest_sessions AS g
      WHERE g.expires_at < v_cutoff AND g.ip_hash IS NOT NULL
      LIMIT p_batch);
  GET DIAGNOSTICS v_anonymised = ROW_COUNT;

  RETURN QUERY SELECT v_deleted, v_anonymised;
END
$$;

-- 4.5 Expired idempotency keys (their stored answers are no longer replayed).
CREATE FUNCTION worker_cleanup_idempotency_keys(p_batch integer)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count bigint;
BEGIN
  IF p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'worker_cleanup_idempotency_keys: invalid arguments' USING ERRCODE = '22023';
  END IF;
  DELETE FROM idempotency_keys AS k
   WHERE k.id IN (SELECT i.id FROM idempotency_keys AS i WHERE i.expires_at < now() LIMIT p_batch);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

-- 4.6 Published outbox events older than the catch-up window. Unpublished
--     events are never deleted, whatever their age.
CREATE FUNCTION worker_cleanup_outbox(p_keep_hours integer, p_batch integer)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count bigint;
BEGIN
  IF p_keep_hours IS NULL OR p_keep_hours NOT BETWEEN 1 AND 8760
     OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'worker_cleanup_outbox: invalid arguments' USING ERRCODE = '22023';
  END IF;
  DELETE FROM outbox_events AS e
   WHERE e.id IN (
     SELECT o.id FROM outbox_events AS o
      WHERE o.published_at IS NOT NULL
        AND o.published_at < now() - make_interval(hours => p_keep_hours)
      -- Oldest first within each venue, so what remains of a venue's history
      -- never has holes (catch-up relies on that).
      ORDER BY o.venue_id, o.seq
      LIMIT p_batch);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

-- 4.7 Health of the relay, for the reconciler: how far behind it is.
CREATE FUNCTION worker_outbox_backlog()
RETURNS TABLE (unpublished bigint, oldest_age_seconds double precision)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::bigint,
         COALESCE(EXTRACT(EPOCH FROM (now() - min(e.created_at)))::double precision, 0)
    FROM outbox_events AS e
   WHERE e.published_at IS NULL
$$;

-- -----------------------------------------------------------------------------
-- 5. Privileges
-- -----------------------------------------------------------------------------

REVOKE ALL ON FUNCTION worker_outbox_claim(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_outbox_mark_published(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_escalate_unacknowledged_orders(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_cleanup_guest_sessions(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_cleanup_idempotency_keys(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_cleanup_outbox(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_outbox_backlog() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION worker_outbox_claim(integer, integer) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_outbox_mark_published(uuid[]) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_escalate_unacknowledged_orders(integer) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_cleanup_guest_sessions(integer, integer) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_cleanup_idempotency_keys(integer) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_cleanup_outbox(integer, integer) TO tableflow_worker;
GRANT EXECUTE ON FUNCTION worker_outbox_backlog() TO tableflow_worker;

-- The auth cleanup moves from the API's role to the worker: nothing in the API
-- calls it, and the role that serves requests should not purge data.
REVOKE EXECUTE ON FUNCTION cleanup_expired_auth() FROM tableflow_app;
GRANT EXECUTE ON FUNCTION cleanup_expired_auth() TO tableflow_worker;

-- The worker role reaches nothing else. (It cannot even read the tables these
-- functions touch: every function runs with the owner's rights.)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tableflow_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM tableflow_worker;
