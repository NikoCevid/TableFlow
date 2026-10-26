-- Phase 13: one switch that stops QR ordering for a whole venue (operational
-- fallback, A-172). Guests can still be told what is happening; no new order
-- is accepted until a manager switches it back on. Tables keep their own
-- switch; ordering is possible only when both are on.

ALTER TABLE "venues" ADD COLUMN "ordering_enabled" BOOLEAN NOT NULL DEFAULT true;

-- Managers change it through the application (venue.update).
GRANT UPDATE (ordering_enabled) ON venues TO tableflow_app;

-- The guest lookups report whether ordering is possible at all: table AND venue.
-- Same signatures (the column keeps its name), so grants stay as they are.
CREATE OR REPLACE FUNCTION resolve_qr_token(p_token_hash text)
RETURNS TABLE (
  qr_code_id uuid,
  venue_id uuid,
  table_id uuid,
  qr_status qr_status,
  grace_until timestamptz,
  table_active boolean,
  table_ordering_enabled boolean,
  table_deleted boolean,
  venue_status venue_status,
  guest_session_ttl_minutes integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT q.id, q.venue_id, q.table_id, q.status, q.grace_until,
         t.active, t.ordering_enabled AND v.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status, v.guest_session_ttl_minutes
  FROM qr_codes AS q
  JOIN tables AS t ON t.venue_id = q.venue_id AND t.id = q.table_id
  JOIN venues AS v ON v.id = q.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND q.token_hash = p_token_hash::bpchar
$$;

CREATE OR REPLACE FUNCTION resolve_guest_session(p_token_hash text)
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
  venue_status venue_status
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.venue_id, s.table_id, s.qr_code_id, s.status, s.expires_at, s.last_seen_at,
         q.status, q.grace_until,
         t.active, t.ordering_enabled AND v.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status
  FROM guest_sessions AS s
  JOIN qr_codes AS q ON q.venue_id = s.venue_id AND q.id = s.qr_code_id
  JOIN tables AS t ON t.venue_id = s.venue_id AND t.id = s.table_id
  JOIN venues AS v ON v.id = s.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;
