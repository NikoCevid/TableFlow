-- A-212 part D: orders for an empty table.
--
-- 1. A guest session also ends after a time without activity (default 30
--    minutes, 10–180), besides its lifetime (`guest_session_ttl_minutes`,
--    default 180). The application decides it from `last_seen_at`; nothing is
--    written when it happens.
-- 2. A new reason the guest is told, NOBODY_AT_TABLE ("Nema nikoga za
--    stolom"). Rejecting or cancelling with it also ends the session that sent
--    the order; the session keeps why (`ended_reason`), so the guest is told
--    that instead of a bare "the session ended".
--
-- Forward only and additive: a column with a default and a CHECK, a nullable
-- column, the reason-code CHECKs replaced by the same list plus one code (every
-- row already there still passes), and resolve_guest_session() returning two
-- more columns.

-- 1. The idle limit, a setting of the venue. Last column of venues (column
-- order follows the migrations).
ALTER TABLE "venues" ADD COLUMN "guest_session_idle_minutes" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE venues
  ADD CONSTRAINT venues_guest_session_idle_range CHECK (guest_session_idle_minutes BETWEEN 10 AND 180);

-- Managers change it through the application (venue.update), like the lifetime.
GRANT UPDATE (guest_session_idle_minutes) ON venues TO tableflow_app;

-- 2. Why a session was ended by staff. Only on an ended session; a closed
-- list (a reason may be added, never renamed: old sessions keep it).
-- guest_sessions is granted table-wide to the runtime role, so the column
-- needs no grant of its own.
ALTER TABLE "guest_sessions" ADD COLUMN "ended_reason" TEXT;
ALTER TABLE guest_sessions
  ADD CONSTRAINT guest_sessions_ended_reason_valid CHECK (
    ended_reason IS NULL
    OR (status <> 'ACTIVE' AND ended_reason IN ('nobody_at_table'))
  );

-- The reason codes of A-201 with NOBODY_AT_TABLE (mirrors CANCEL_REASON_CODES).
ALTER TABLE orders DROP CONSTRAINT orders_cancel_reason_code_valid;
ALTER TABLE orders
  ADD CONSTRAINT orders_cancel_reason_code_valid CHECK (
    cancel_reason_code IS NULL
    OR (status = 'CANCELLED'
        AND cancel_reason_code IN
          ('SOLD_OUT', 'NOT_SERVING_NOW', 'DUPLICATE', 'ASK_STAFF', 'OTHER', 'NOBODY_AT_TABLE'))
  );

ALTER TABLE order_status_history DROP CONSTRAINT order_status_history_reason_code_valid;
ALTER TABLE order_status_history
  ADD CONSTRAINT order_status_history_reason_code_valid CHECK (
    reason_code IS NULL
    OR (to_status = 'CANCELLED'
        AND reason_code IN
          ('SOLD_OUT', 'NOT_SERVING_NOW', 'DUPLICATE', 'ASK_STAFF', 'OTHER', 'NOBODY_AT_TABLE'))
  );

-- 3. The guest lookup reports the idle limit and why a session was ended. A
-- function's result columns cannot be changed in place: dropped and created
-- again in this transaction, with its grants restated.
DROP FUNCTION resolve_guest_session(text);

CREATE FUNCTION resolve_guest_session(p_token_hash text)
RETURNS TABLE (
  guest_session_id uuid,
  venue_id uuid,
  table_id uuid,
  qr_code_id uuid,
  session_status guest_session_status,
  expires_at timestamptz,
  last_seen_at timestamptz,
  qr_status qr_status,
  qr_grace_until timestamptz,
  table_active boolean,
  table_ordering_enabled boolean,
  table_deleted boolean,
  venue_status venue_status,
  ended_reason text,
  guest_session_idle_minutes integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.venue_id, s.table_id, s.qr_code_id, s.status, s.expires_at, s.last_seen_at,
         q.status, q.grace_until,
         t.active, t.ordering_enabled AND v.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status, s.ended_reason, v.guest_session_idle_minutes
  FROM guest_sessions AS s
  JOIN qr_codes AS q ON q.venue_id = s.venue_id AND q.id = s.qr_code_id
  JOIN tables AS t ON t.venue_id = s.venue_id AND t.id = s.table_id
  JOIN venues AS v ON v.id = s.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;

REVOKE ALL ON FUNCTION resolve_guest_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_guest_session(text) TO tableflow_app;
