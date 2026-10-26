-- Phase 13: numbers the worker exports as metrics (A-173). Counts only,
-- across all venues: no row, no id, no tenant data leaves the function.

CREATE FUNCTION worker_operational_stats()
RETURNS TABLE (
  unacknowledged_overdue bigint,
  unacknowledged_oldest_age_seconds double precision,
  analytics_days_pending bigint,
  venues_ordering_paused bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    (SELECT count(*)::bigint
       FROM orders AS o JOIN venues AS v ON v.id = o.venue_id
      WHERE o.acknowledged_at IS NULL
        AND o.status NOT IN ('DELIVERED', 'CANCELLED')
        AND v.status = 'ACTIVE'
        AND o.created_at <= now() - make_interval(secs => v.unacknowledged_alert_seconds)),
    (SELECT COALESCE(EXTRACT(EPOCH FROM (now() - min(o.created_at)))::double precision, 0)
       FROM orders AS o JOIN venues AS v ON v.id = o.venue_id
      WHERE o.acknowledged_at IS NULL
        AND o.status NOT IN ('DELIVERED', 'CANCELLED')
        AND v.status = 'ACTIVE'),
    (SELECT count(*)::bigint FROM analytics_dirty_days),
    (SELECT count(*)::bigint FROM venues WHERE status = 'ACTIVE' AND NOT ordering_enabled)
$$;

REVOKE ALL ON FUNCTION worker_operational_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_operational_stats() TO tableflow_worker;
