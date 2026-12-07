-- =============================================================================
-- A-213: two staff roles, OWNER and WAITER. MANAGER and KITCHEN are removed
-- from `member_role` (a café has neither a kitchen nor a manager between the
-- owner and the waiters; setting a venue up is the platform's).
--
-- Forward only. A member or an invitation that still has MANAGER or KITCHEN
-- makes this migration refuse with a clear message:
--   * in development, test and the demo, `pnpm db:migrate` (and the offline
--     runner, and `ops migrate` with APP_ENV development or test) turn them
--     into WAITER first and print how many (packages/database/src/ops/
--     retired-roles.ts), so this migration finds none;
--   * anywhere else the operator decides first (A-213 in docs/DECISIONS.md):
--     the platform changes each such member's role, or removes it, and runs
--     the migration again. Nothing is changed silently.
--
-- Also: a guest session's default time without activity is 10 minutes
-- (was 30). Venues still on the old default move to the new one; a venue
-- whose platform chose another value keeps it. And nobody is escalated to
-- any more (no manager): worker_escalate_unacknowledged_orders() is dropped.
-- =============================================================================

DO $$
DECLARE
  retired_members integer;
  retired_invitations integer;
BEGIN
  SELECT count(*) INTO retired_members
    FROM venue_members WHERE role::text IN ('MANAGER', 'KITCHEN');
  SELECT count(*) INTO retired_invitations
    FROM venue_invitations WHERE role::text IN ('MANAGER', 'KITCHEN');
  IF retired_members > 0 OR retired_invitations > 0 THEN
    RAISE EXCEPTION
      'A-213: % member(s) and % invitation(s) still have the role MANAGER or KITCHEN, which no longer exist. Change them to OWNER or WAITER (or remove them) first; in development, test and the demo "pnpm db:migrate" turns them into WAITER itself.',
      retired_members, retired_invitations
      USING ERRCODE = 'TF002';
  END IF;
END
$$;

-- The one function that returns the type: dropped and made again below.
DROP FUNCTION resolve_invitation(text);

ALTER TYPE member_role RENAME TO member_role_a212;
CREATE TYPE member_role AS ENUM ('OWNER', 'WAITER');
ALTER TABLE venue_members ALTER COLUMN role TYPE member_role USING role::text::member_role;
ALTER TABLE venue_invitations ALTER COLUMN role TYPE member_role USING role::text::member_role;
DROP TYPE member_role_a212;

CREATE FUNCTION resolve_invitation(p_token_hash text)
RETURNS TABLE (
  invitation_id uuid,
  venue_id uuid,
  venue_name text,
  venue_status venue_status,
  email text,
  role member_role,
  expires_at timestamptz,
  accepted_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, i.venue_id, v.name, v.status, i.email, i.role,
         i.expires_at, i.accepted_at, i.revoked_at
  FROM venue_invitations AS i
  JOIN venues AS v ON v.id = i.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND i.token_hash = p_token_hash::bpchar
$$;
REVOKE ALL ON FUNCTION resolve_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_invitation(text) TO tableflow_app;

-- Guest sessions: 10 minutes without activity by default (the range stays 10-180).
ALTER TABLE venues ALTER COLUMN guest_session_idle_minutes SET DEFAULT 10;
UPDATE venues SET guest_session_idle_minutes = 10 WHERE guest_session_idle_minutes = 30;

-- Nobody is escalated to any more: there is no manager (A-213). An order nobody
-- accepted shows "Čeka N min" on the board and rings again every two minutes.
-- The escalations written so far stay (order_escalations is append-only
-- history); nothing writes new ones.
DROP FUNCTION worker_escalate_unacknowledged_orders(integer);
