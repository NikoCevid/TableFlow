-- =============================================================================
-- A-212 part C: "Dovršeno" per table.
--
-- Forward only. The waiter delivers every accepted order of a table at once
-- (POST /venues/:venueId/tables/:tableId/finish); an accepted order stays on
-- the board until then, with no 15-minute rule (A-182).
--
--   1. The state machine: CONFIRMED -> DELIVERED (packages/shared/src/
--      order-state.ts is the source; the test of every (from, to) pair checks
--      both). Only a pair is added, so every history row stays valid under
--      the CHECK that uses the function.
--   2. guest_sessions.ended_reason: also `table_finished` ("Dovršeno" ends the
--      table's sessions).
--   3. The board's index of accepted orders: by id, with no time in it.
--   4. Accepted orders the 15-minute rule had already taken off the board
--      (last change older than 15 minutes) are delivered, so they do not come
--      back to the board. Each step is a normal version step with a history
--      row by SYSTEM. Analytics does not change meaning: accepted and
--      delivered both count as realised (A-181); the marked days are computed
--      again by the worker.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The state machine
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION tf_order_transition_allowed(p_from order_status, p_to order_status) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE p_from
    WHEN 'PENDING'        THEN p_to IN ('CONFIRMED', 'CANCELLED')
    WHEN 'CONFIRMED'      THEN p_to IN ('IN_PREPARATION', 'DELIVERED', 'CANCELLED')
    WHEN 'IN_PREPARATION' THEN p_to IN ('READY', 'CANCELLED')
    WHEN 'READY'          THEN p_to IN ('DELIVERED', 'CANCELLED')
    ELSE false
  END
$$;

-- -----------------------------------------------------------------------------
-- 2. Why a guest session ended
-- -----------------------------------------------------------------------------

ALTER TABLE guest_sessions DROP CONSTRAINT guest_sessions_ended_reason_valid;
ALTER TABLE guest_sessions
  ADD CONSTRAINT guest_sessions_ended_reason_valid CHECK (
    ended_reason IS NULL
    OR (status <> 'ACTIVE' AND ended_reason IN ('nobody_at_table', 'table_finished'))
  );

-- -----------------------------------------------------------------------------
-- 3. The board's accepted orders: all of them, newest first
-- -----------------------------------------------------------------------------

DROP INDEX "orders_board_accepted_idx";
CREATE INDEX "orders_board_accepted_idx" ON "orders"("venue_id", "id")
  WHERE status IN ('CONFIRMED', 'IN_PREPARATION', 'READY');

-- -----------------------------------------------------------------------------
-- 4. Accepted orders already off the board are delivered
-- -----------------------------------------------------------------------------

CREATE TEMPORARY TABLE tf_a212_delivered AS
SELECT id, venue_id
  FROM orders
 WHERE status IN ('CONFIRMED', 'IN_PREPARATION', 'READY')
   AND updated_at < now() - interval '15 minutes';

-- IN_PREPARATION has no step to DELIVERED: through READY, as the kitchen would.
WITH moved AS (
  UPDATE orders AS o
     SET status = 'READY', version = o.version + 1
    FROM tf_a212_delivered AS d
   WHERE o.venue_id = d.venue_id AND o.id = d.id AND o.status = 'IN_PREPARATION'
  RETURNING o.id, o.venue_id
)
INSERT INTO order_status_history
  (id, venue_id, order_id, from_status, to_status, actor_type, reason, created_at)
SELECT tf_uuidv7(), venue_id, id, 'IN_PREPARATION', 'READY', 'SYSTEM',
       'A-212: accepted before "Dovršeno" existed', now()
  FROM moved;

WITH moved AS (
  UPDATE orders AS o
     SET status = 'DELIVERED', version = o.version + 1
    FROM tf_a212_delivered AS d
   WHERE o.venue_id = d.venue_id AND o.id = d.id AND o.status = 'READY'
  RETURNING o.id, o.venue_id
)
INSERT INTO order_status_history
  (id, venue_id, order_id, from_status, to_status, actor_type, reason, created_at)
SELECT tf_uuidv7(), venue_id, id, 'READY', 'DELIVERED', 'SYSTEM',
       'A-212: accepted before "Dovršeno" existed', now()
  FROM moved;

WITH moved AS (
  UPDATE orders AS o
     SET status = 'DELIVERED', version = o.version + 1
    FROM tf_a212_delivered AS d
   WHERE o.venue_id = d.venue_id AND o.id = d.id AND o.status = 'CONFIRMED'
  RETURNING o.id, o.venue_id
)
INSERT INTO order_status_history
  (id, venue_id, order_id, from_status, to_status, actor_type, reason, created_at)
SELECT tf_uuidv7(), venue_id, id, 'CONFIRMED', 'DELIVERED', 'SYSTEM',
       'A-212: accepted before "Dovršeno" existed', now()
  FROM moved;

DROP TABLE tf_a212_delivered;
