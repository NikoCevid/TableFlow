-- =============================================================================
-- A-204: the retention of security notifications moves to the worker's
-- cleanup job, with every other retention.
--
-- A row (sent or not) is kept 30 days after its event, then deleted by
-- cleanup_security_notifications(), which only the worker may run. Until now
-- the API's claim deleted them on each delivery; that DELETE is removed, so
-- the runtime role's delivery only claims (one owner of retention).
-- =============================================================================

CREATE FUNCTION cleanup_security_notifications(p_limit integer)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted bigint;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'cleanup_security_notifications: a limit of 1..100000' USING ERRCODE = '22023';
  END IF;

  DELETE FROM security_notifications AS n
   WHERE n.id IN (
     SELECT o.id FROM security_notifications AS o
      WHERE o.occurred_at < now() - interval '30 days'
      ORDER BY o.occurred_at
      LIMIT p_limit);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;

REVOKE ALL ON FUNCTION cleanup_security_notifications(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cleanup_security_notifications(integer) TO tableflow_worker;

-- The claim, unchanged but for the DELETE. Claimed with FOR UPDATE SKIP LOCKED
-- and leased for 5 minutes: two instances never hold the same row.
CREATE OR REPLACE FUNCTION auth_claim_security_notifications(p_limit integer)
RETURNS TABLE (id uuid, email text, kind text, device text, occurred_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'auth_claim_security_notifications: a limit of 1..500' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH picked AS (
    SELECT p.id
      FROM security_notifications AS p
     WHERE p.sent_at IS NULL
       AND p.attempts < 5
       AND p.occurred_at > now() - interval '1 day'
       AND (p.claimed_at IS NULL OR p.claimed_at < now() - interval '5 minutes')
     ORDER BY p.occurred_at, p.id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE security_notifications AS n
       SET claimed_at = now(), attempts = n.attempts + 1
      FROM picked
     WHERE n.id = picked.id
    RETURNING n.id, n.user_id, n.kind, n.device, n.occurred_at
  )
  SELECT c.id, u.email::text, c.kind, c.device, c.occurred_at::timestamptz
    FROM claimed AS c
    JOIN users AS u ON u.id = c.user_id
   WHERE u.status = 'ACTIVE' AND u.deleted_at IS NULL AND u.pseudonymized_at IS NULL
   ORDER BY c.occurred_at, c.id;
END
$$;
