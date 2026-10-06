-- =============================================================================
-- Phase 3: QR codes and guest sessions.
--
-- PART 1 (in step with schema.prisma): a guest session's QR code must be a code
-- of the session's own table. Until now the session referenced its table and
-- its code separately, so nothing tied the two together.
--
-- PART 2 adds integrity that Prisma cannot model:
--
--   1. resolve_guest_session() additionally returns the state of the QR code
--      the session was created from, so "the code was rotated or revoked" ends
--      the session in the same lookup, without a mass UPDATE at rotation time.
--   2. Triggers that make a QR code and a guest session tamper-proof even for
--      the owner role and for application code that forgets a WHERE clause.
-- =============================================================================

-- =============================================================================
-- PART 1: schema
-- =============================================================================

-- CreateIndex
CREATE UNIQUE INDEX "qr_codes_venue_id_table_id_id_key" ON "qr_codes"("venue_id", "table_id", "id");

-- DropForeignKey
ALTER TABLE "guest_sessions" DROP CONSTRAINT "guest_sessions_venue_id_qr_code_id_fkey";

-- DropIndex
DROP INDEX "guest_sessions_venue_id_table_id_idx";

-- CreateIndex
CREATE INDEX "guest_sessions_venue_id_table_id_qr_code_id_idx" ON "guest_sessions"("venue_id", "table_id", "qr_code_id");

-- AddForeignKey
ALTER TABLE "guest_sessions" ADD CONSTRAINT "guest_sessions_venue_id_table_id_qr_code_id_fkey" FOREIGN KEY ("venue_id", "table_id", "qr_code_id") REFERENCES "qr_codes"("venue_id", "table_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- =============================================================================
-- PART 2: integrity that Prisma cannot model
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Guest session lookup
-- -----------------------------------------------------------------------------

-- The return type changes, so the function is dropped and recreated (inside the
-- migration's transaction: there is no moment without it).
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
  venue_status venue_status
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.venue_id, s.table_id, s.qr_code_id, s.status, s.expires_at, s.last_seen_at,
         q.status, q.grace_until,
         t.active, t.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status
  FROM guest_sessions AS s
  JOIN qr_codes AS q ON q.venue_id = s.venue_id AND q.id = s.qr_code_id
  JOIN tables AS t ON t.venue_id = s.venue_id AND t.id = s.table_id
  JOIN venues AS v ON v.id = s.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;

REVOKE ALL ON FUNCTION resolve_guest_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_guest_session(text) TO tableflow_app;

-- -----------------------------------------------------------------------------
-- 2. Triggers
-- -----------------------------------------------------------------------------

-- A QR code is a printed object: what it is (its token, its table) never
-- changes, and its life only moves forward: ACTIVE -> ROTATED -> REVOKED.
-- A rotated or revoked code can never become scannable again, and a grace
-- period can be cut short but never extended.
CREATE FUNCTION tf_qr_codes_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.table_id IS DISTINCT FROM OLD.table_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.token_prefix IS DISTINCT FROM OLD.token_prefix
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable QR code column changed'
      USING ERRCODE = 'TF002', TABLE = 'qr_codes';
  END IF;

  IF OLD.status = 'REVOKED' AND NEW.status <> 'REVOKED' THEN
    RAISE EXCEPTION 'a revoked QR code cannot be reactivated'
      USING ERRCODE = 'TF002', TABLE = 'qr_codes', COLUMN = 'status';
  END IF;

  IF OLD.status = 'ROTATED' THEN
    IF NEW.status = 'ACTIVE' THEN
      RAISE EXCEPTION 'a rotated QR code cannot be reactivated'
        USING ERRCODE = 'TF002', TABLE = 'qr_codes', COLUMN = 'status';
    END IF;
    IF NEW.status = 'ROTATED' THEN
      IF NEW.rotated_at IS DISTINCT FROM OLD.rotated_at THEN
        RAISE EXCEPTION 'rotated_at of a QR code is immutable'
          USING ERRCODE = 'TF002', TABLE = 'qr_codes', COLUMN = 'rotated_at';
      END IF;
      IF NEW.grace_until IS NOT NULL
         AND (OLD.grace_until IS NULL OR NEW.grace_until > OLD.grace_until) THEN
        RAISE EXCEPTION 'the grace period of a rotated QR code cannot be extended'
          USING ERRCODE = 'TF002', TABLE = 'qr_codes', COLUMN = 'grace_until';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER qr_codes_before_update
  BEFORE UPDATE ON qr_codes
  FOR EACH ROW EXECUTE FUNCTION tf_qr_codes_before_update();

-- A guest session is what it was created as: it cannot move to another table
-- or code, cannot be extended, and once it is no longer ACTIVE it stays that
-- way. The IP hash may only be erased (retention), never replaced.
CREATE FUNCTION tf_guest_sessions_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.table_id IS DISTINCT FROM OLD.table_id
     OR NEW.qr_code_id IS DISTINCT FROM OLD.qr_code_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable guest session column changed'
      USING ERRCODE = 'TF002', TABLE = 'guest_sessions';
  END IF;

  IF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'a guest session cannot be extended'
      USING ERRCODE = 'TF002', TABLE = 'guest_sessions', COLUMN = 'expires_at';
  END IF;

  IF OLD.status <> 'ACTIVE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'a guest session that has ended cannot change status'
      USING ERRCODE = 'TF002', TABLE = 'guest_sessions', COLUMN = 'status';
  END IF;

  IF NEW.ip_hash IS NOT NULL AND NEW.ip_hash IS DISTINCT FROM OLD.ip_hash THEN
    RAISE EXCEPTION 'the IP hash of a guest session can only be erased'
      USING ERRCODE = 'TF002', TABLE = 'guest_sessions', COLUMN = 'ip_hash';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER guest_sessions_before_update
  BEFORE UPDATE ON guest_sessions
  FOR EACH ROW EXECUTE FUNCTION tf_guest_sessions_before_update();
