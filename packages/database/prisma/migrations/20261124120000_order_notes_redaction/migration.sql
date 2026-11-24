-- =============================================================================
-- A-201 part 4: notes are erasable, never editable (GDPR). Part 2's line note.
--
-- A note can name an allergy (health data, GDPR Art. 9). The only change ever
-- allowed to a note is its removal (redaction), after the retention period or
-- on request. A note is never changed into another text.
--
--   1. orders: notes_redacted_at and notes_redaction_reason (a code).
--   2. order_item_notes: the line's note, in its own tenant table, because
--      order_items is append-only. Insert, read, and one redaction.
--   3. tf_orders_before_update: a redaction-only branch before the rules. It
--      changes nothing but guest_note (to NULL), notes_redacted_at (NULL to
--      now) and notes_redaction_reason, once, in ANY status, without a version
--      step. Everything else goes through rules 1-5 as before.
--   4. The runtime role's UPDATE on orders becomes a column grant: it cannot
--      even name guest_note or the redaction columns.
--   5. Who redacts: SECURITY DEFINER functions only.
--        redact_order_notes(order)            runtime role, current venue, GUEST_REQUEST
--        worker_redact_order_notes(days, n)   worker role, every venue, RETENTION
--      Both also rewrite the stored 201 of the order's idempotency key, which
--      holds the notes, instead of deleting it (a deleted key would let a retry
--      place the order a second time).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. orders
-- -----------------------------------------------------------------------------

ALTER TABLE orders
  ADD COLUMN "notes_redacted_at" TIMESTAMPTZ(3),
  ADD COLUMN "notes_redaction_reason" TEXT;

ALTER TABLE orders
  ADD CONSTRAINT orders_notes_redaction_reason_valid
    CHECK (notes_redaction_reason IS NULL OR notes_redaction_reason IN ('RETENTION', 'GUEST_REQUEST')),
  ADD CONSTRAINT orders_notes_redaction_complete
    CHECK ((notes_redacted_at IS NULL) = (notes_redaction_reason IS NULL)),
  ADD CONSTRAINT orders_notes_redacted_has_no_note
    CHECK (notes_redacted_at IS NULL OR guest_note IS NULL);

-- The retention scan: orders that still have a note of their own.
CREATE INDEX "orders_guest_note_created_at_idx" ON "orders"("created_at")
  WHERE guest_note IS NOT NULL;

-- A new order is never born redacted.
CREATE FUNCTION tf_orders_insert_not_redacted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.notes_redacted_at IS NOT NULL OR NEW.notes_redaction_reason IS NOT NULL THEN
    RAISE EXCEPTION 'a new order cannot be redacted'
      USING ERRCODE = 'TF005', TABLE = 'orders';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER orders_insert_not_redacted
  BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION tf_orders_insert_not_redacted();

-- -----------------------------------------------------------------------------
-- 2. order_item_notes
-- -----------------------------------------------------------------------------

CREATE TABLE "order_item_notes" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redacted_at" TIMESTAMPTZ(3),
    "redaction_reason" TEXT,

    CONSTRAINT "order_item_notes_pkey" PRIMARY KEY ("id")
);

-- One note per line.
CREATE UNIQUE INDEX "order_item_notes_venue_id_order_item_id_key"
  ON "order_item_notes"("venue_id", "order_item_id");
-- The retention scan: notes not removed yet.
CREATE INDEX "order_item_notes_created_at_idx" ON "order_item_notes"("created_at")
  WHERE note IS NOT NULL;

ALTER TABLE "order_item_notes" ADD CONSTRAINT "order_item_notes_venue_id_order_item_id_fkey"
  FOREIGN KEY ("venue_id", "order_item_id") REFERENCES "order_items"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE order_item_notes
  ADD CONSTRAINT order_item_notes_note_length
    CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 280),
  -- A row is either a note or the record of its removal.
  ADD CONSTRAINT order_item_notes_note_or_redaction
    CHECK ((note IS NULL) = (redacted_at IS NOT NULL)),
  ADD CONSTRAINT order_item_notes_redaction_reason_valid
    CHECK (redaction_reason IS NULL OR redaction_reason IN ('RETENTION', 'GUEST_REQUEST')),
  ADD CONSTRAINT order_item_notes_redaction_complete
    CHECK ((redacted_at IS NULL) = (redaction_reason IS NULL));

ALTER TABLE order_item_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_item_notes FOR ALL
  USING (venue_id = (SELECT app_venue_id()))
  WITH CHECK (venue_id = (SELECT app_venue_id()));

-- A note is written with its line: never redacted at birth, never on an order
-- whose notes were removed, and dated like its ORDER (the retention period
-- runs from orders.created_at, and the scan reads this copy of it).
CREATE FUNCTION tf_order_item_notes_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_created_at timestamptz;
  v_redacted_at timestamptz;
BEGIN
  IF NEW.redacted_at IS NOT NULL OR NEW.redaction_reason IS NOT NULL OR NEW.note IS NULL THEN
    RAISE EXCEPTION 'a new line note must be a note'
      USING ERRCODE = 'TF005', TABLE = 'order_item_notes';
  END IF;
  SELECT o.created_at, o.notes_redacted_at INTO v_created_at, v_redacted_at
    FROM order_items AS i
    JOIN orders AS o ON o.venue_id = i.venue_id AND o.id = i.order_id
   WHERE i.venue_id = NEW.venue_id AND i.id = NEW.order_item_id;
  IF NOT FOUND THEN
    -- The foreign key reports it with its own message.
    RETURN NEW;
  END IF;
  IF v_redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'the notes of this order were removed'
      USING ERRCODE = 'TF002', TABLE = 'order_item_notes';
  END IF;
  NEW.created_at := v_created_at;
  RETURN NEW;
END
$$;

CREATE TRIGGER order_item_notes_before_insert
  BEFORE INSERT ON order_item_notes
  FOR EACH ROW EXECUTE FUNCTION tf_order_item_notes_before_insert();

-- The one change: note -> NULL, once, with a reason; the time is the database's.
CREATE FUNCTION tf_order_item_notes_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a line note is never deleted, only redacted'
      USING ERRCODE = 'TF002', TABLE = 'order_item_notes';
  END IF;
  IF OLD.note IS NULL
     OR NEW.note IS NOT NULL
     OR OLD.redacted_at IS NOT NULL
     OR NEW.redacted_at IS NULL
     OR NEW.redaction_reason IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
     OR NEW.order_item_id IS DISTINCT FROM OLD.order_item_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'a line note can only be redacted, once'
      USING ERRCODE = 'TF002', TABLE = 'order_item_notes';
  END IF;
  NEW.redacted_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER order_item_notes_guard
  BEFORE UPDATE OR DELETE ON order_item_notes
  FOR EACH ROW EXECUTE FUNCTION tf_order_item_notes_guard();
CREATE TRIGGER order_item_notes_no_truncate
  BEFORE TRUNCATE ON order_item_notes
  FOR EACH STATEMENT EXECUTE FUNCTION tf_prevent_mutation();

REVOKE ALL ON order_item_notes FROM PUBLIC;
GRANT SELECT, INSERT ON order_item_notes TO tableflow_app;

-- -----------------------------------------------------------------------------
-- 3. tf_orders_before_update with the redaction-only branch
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION tf_orders_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- 0. Redaction (A-201 part 4). Only guest_note (to NULL), notes_redacted_at
  --    (NULL to set) and notes_redaction_reason differ from the old row, and
  --    the order was not redacted before. Allowed in every status, terminal
  --    ones included. It is not a workflow step: no version step, no
  --    updated_at, no outbox event. The rows are compared whole, so a column
  --    added later is protected without editing this branch.
  IF OLD.notes_redacted_at IS NULL
     AND NEW.notes_redacted_at IS NOT NULL
     AND NEW.notes_redaction_reason IS NOT NULL
     AND NEW.guest_note IS NULL
     AND (to_jsonb(NEW) - ARRAY['guest_note', 'notes_redacted_at', 'notes_redaction_reason'])
       = (to_jsonb(OLD) - ARRAY['guest_note', 'notes_redacted_at', 'notes_redaction_reason']) THEN
    NEW.notes_redacted_at := now();
    RETURN NEW;
  END IF;

  -- 1. Identity, pricing, placement and notes never change after creation.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
     OR NEW.table_id IS DISTINCT FROM OLD.table_id
     OR NEW.guest_session_id IS DISTINCT FROM OLD.guest_session_id
     OR NEW.business_date IS DISTINCT FROM OLD.business_date
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.total_gross IS DISTINCT FROM OLD.total_gross
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.guest_note IS DISTINCT FROM OLD.guest_note
     OR NEW.notes_redacted_at IS DISTINCT FROM OLD.notes_redacted_at
     OR NEW.notes_redaction_reason IS DISTINCT FROM OLD.notes_redaction_reason
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable order column changed'
      USING ERRCODE = 'TF002', TABLE = 'orders';
  END IF;

  -- 2. Terminal orders are frozen completely.
  IF OLD.status IN ('DELIVERED', 'CANCELLED') THEN
    RAISE EXCEPTION 'order is % and can no longer change', OLD.status
      USING ERRCODE = 'TF004', TABLE = 'orders';
  END IF;

  -- 3. Compare-and-swap: every update is exactly one version step.
  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'order version conflict'
      USING ERRCODE = '40001', TABLE = 'orders', COLUMN = 'version';
  END IF;

  -- 4. State machine.
  IF NEW.status <> OLD.status THEN
    IF NOT tf_order_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'order transition % -> % is not allowed', OLD.status, NEW.status
        USING ERRCODE = 'TF003', TABLE = 'orders', COLUMN = 'status';
    END IF;
    -- Cancelling an order the venue already accepted needs a reason.
    IF NEW.status = 'CANCELLED'
       AND OLD.status IN ('CONFIRMED', 'IN_PREPARATION', 'READY')
       AND (NEW.cancel_reason IS NULL OR btrim(NEW.cancel_reason) = '') THEN
      RAISE EXCEPTION 'cancel_reason is required when cancelling an accepted order'
        USING ERRCODE = 'TF007', TABLE = 'orders', COLUMN = 'cancel_reason';
    END IF;
  END IF;

  -- 5. An acknowledgement is recorded once.
  IF OLD.acknowledged_at IS NOT NULL
     AND (NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at
          OR NEW.acknowledged_by_user_id IS DISTINCT FROM OLD.acknowledged_by_user_id) THEN
    RAISE EXCEPTION 'order acknowledgement is immutable once recorded'
      USING ERRCODE = 'TF002', TABLE = 'orders';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- -----------------------------------------------------------------------------
-- 4. The runtime role's UPDATE on orders: exactly the columns it sets.
--      transition:  status, version, cancel_reason, cancel_reason_code,
--                   acknowledged_at, acknowledged_by_user_id
--      acknowledge: version, acknowledged_at, acknowledged_by_user_id
--      AUTO accept: status, version (Prisma adds updated_at, @updatedAt)
--    The trigger sets updated_at itself; Prisma names it, so it is granted.
-- -----------------------------------------------------------------------------

REVOKE UPDATE ON orders FROM tableflow_app;
GRANT UPDATE (
  status, version, cancel_reason, cancel_reason_code,
  acknowledged_at, acknowledged_by_user_id, updated_at
) ON orders TO tableflow_app;

-- -----------------------------------------------------------------------------
-- 5. Redaction functions
-- -----------------------------------------------------------------------------

-- The stored answer of an idempotent request, without notes: guestNote and
-- every items[].note become null. Everything else, the order of the lines
-- included, stays as it was, so a retry still gets its order back.
CREATE FUNCTION tf_redact_notes_in_body(p_body jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_body IS NULL OR jsonb_typeof(p_body) <> 'object' THEN p_body
    ELSE
      (CASE WHEN p_body ? 'guestNote' THEN p_body || '{"guestNote": null}'::jsonb ELSE p_body END)
      || CASE
           WHEN jsonb_typeof(p_body -> 'items') = 'array' THEN jsonb_build_object('items', (
             SELECT COALESCE(jsonb_agg(
                      CASE WHEN jsonb_typeof(x.item) = 'object' AND x.item ? 'note'
                           THEN x.item || '{"note": null}'::jsonb ELSE x.item END
                      ORDER BY x.ord), '[]'::jsonb)
               FROM jsonb_array_elements(p_body -> 'items') WITH ORDINALITY AS x(item, ord)))
           ELSE '{}'::jsonb
         END
  END
$$;

-- Internal (no grant): removes every note of one order. Returns how many notes
-- were removed (the order's own note counts as one); 0 when there were none
-- or they were removed before. Called only by the two functions below.
CREATE FUNCTION tf_redact_order_notes(p_venue_id uuid, p_order_id uuid, p_reason text)
RETURNS integer
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_had_note boolean;
  v_redacted_at timestamptz;
  v_lines integer;
BEGIN
  SELECT o.guest_note IS NOT NULL, o.notes_redacted_at INTO v_had_note, v_redacted_at
    FROM orders AS o
   WHERE o.venue_id = p_venue_id AND o.id = p_order_id
     FOR NO KEY UPDATE;
  IF NOT FOUND OR v_redacted_at IS NOT NULL THEN
    RETURN 0;
  END IF;

  UPDATE order_item_notes AS n
     SET note = NULL, redaction_reason = p_reason, redacted_at = now()
    FROM order_items AS i
   WHERE i.venue_id = p_venue_id AND i.order_id = p_order_id
     AND n.venue_id = i.venue_id AND n.order_item_id = i.id
     AND n.note IS NOT NULL;
  GET DIAGNOSTICS v_lines = ROW_COUNT;

  IF NOT v_had_note AND v_lines = 0 THEN
    RETURN 0;
  END IF;

  UPDATE orders AS o
     SET guest_note = NULL, notes_redacted_at = now(), notes_redaction_reason = p_reason
   WHERE o.venue_id = p_venue_id AND o.id = p_order_id;

  UPDATE idempotency_keys AS k
     SET response_body = tf_redact_notes_in_body(k.response_body)
   WHERE k.venue_id = p_venue_id AND k.resource_id = p_order_id
     AND k.response_body IS NOT NULL;

  RETURN v_lines + CASE WHEN v_had_note THEN 1 ELSE 0 END;
END
$$;

-- On request (GUEST_REQUEST), for the runtime role: only an order of the venue
-- of the current context. NULL when there is no such order. The API checks
-- the permission (order.notes.redact) and writes the audit entry.
CREATE FUNCTION redact_order_notes(p_order_id uuid)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_venue_id uuid := app_venue_id();
BEGIN
  IF v_venue_id IS NULL THEN
    RAISE EXCEPTION 'redact_order_notes: no venue context' USING ERRCODE = '42501';
  END IF;
  IF p_order_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM orders AS o WHERE o.venue_id = v_venue_id AND o.id = p_order_id) THEN
    RETURN NULL;
  END IF;
  RETURN tf_redact_order_notes(v_venue_id, p_order_id, 'GUEST_REQUEST');
END
$$;

-- Retention (RETENTION), for the worker role: orders created more than
-- p_retention_days ago that still have a note, oldest first, at most p_batch
-- orders per call. One audit entry per venue and call, with counts only.
-- Returns what it did per venue. Idempotent: a redacted order is not found
-- again; an order being changed right now is skipped until the next call.
CREATE FUNCTION worker_redact_order_notes(p_retention_days integer, p_batch integer)
RETURNS TABLE (venue_id uuid, orders bigint, notes bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cutoff timestamptz;
  r record;
  v_removed integer;
  v_venues uuid[] := '{}';
  v_orders bigint[] := '{}';
  v_notes bigint[] := '{}';
  v_at integer;
BEGIN
  IF p_retention_days IS NULL OR p_retention_days NOT BETWEEN 1 AND 3650
     OR p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'worker_redact_order_notes: invalid arguments' USING ERRCODE = '22023';
  END IF;
  v_cutoff := now() - make_interval(days => p_retention_days);

  FOR r IN
    SELECT o.id, o.venue_id
      FROM orders AS o
     WHERE o.id IN (
             SELECT g.id FROM orders AS g
              WHERE g.guest_note IS NOT NULL AND g.created_at < v_cutoff
             UNION
             SELECT i.order_id FROM order_item_notes AS n
               JOIN order_items AS i ON i.venue_id = n.venue_id AND i.id = n.order_item_id
              WHERE n.note IS NOT NULL AND n.created_at < v_cutoff)
       AND o.created_at < v_cutoff
       AND o.notes_redacted_at IS NULL
     ORDER BY o.created_at, o.id
     LIMIT p_batch
       FOR NO KEY UPDATE OF o SKIP LOCKED
  LOOP
    v_removed := tf_redact_order_notes(r.venue_id, r.id, 'RETENTION');
    IF v_removed > 0 THEN
      v_at := array_position(v_venues, r.venue_id);
      IF v_at IS NULL THEN
        v_venues := v_venues || r.venue_id;
        v_orders := v_orders || 1::bigint;
        v_notes := v_notes || v_removed::bigint;
      ELSE
        v_orders[v_at] := v_orders[v_at] + 1;
        v_notes[v_at] := v_notes[v_at] + v_removed;
      END IF;
    END IF;
  END LOOP;

  FOR v_at IN 1 .. coalesce(array_length(v_venues, 1), 0) LOOP
    INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, entity_id, after, created_at)
    VALUES (tf_uuidv7(), v_venues[v_at], 'SYSTEM', 'order.notes_redacted', 'venue', v_venues[v_at],
            jsonb_build_object('reason', 'RETENTION', 'orders', v_orders[v_at], 'notes', v_notes[v_at]),
            now());
    venue_id := v_venues[v_at];
    orders := v_orders[v_at];
    notes := v_notes[v_at];
    RETURN NEXT;
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION tf_redact_notes_in_body(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_redact_order_notes(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION redact_order_notes(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION worker_redact_order_notes(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_orders_insert_not_redacted() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_order_item_notes_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_order_item_notes_guard() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION redact_order_notes(uuid) TO tableflow_app;
GRANT EXECUTE ON FUNCTION worker_redact_order_notes(integer, integer) TO tableflow_worker;

-- The worker role reaches no table, the new one included.
REVOKE ALL ON order_item_notes FROM tableflow_worker;
