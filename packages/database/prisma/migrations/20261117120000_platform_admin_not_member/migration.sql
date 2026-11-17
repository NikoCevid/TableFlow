-- =============================================================================
-- A platform administrator is never a member of a venue (A-195). Additive:
-- two trigger functions and their triggers; nothing is changed or deleted.
--
-- A membership that is not soft-deleted (whatever its status) and the platform
-- flag exclude each other, enforced from both sides:
--   * venue_members: a live row of a platform administrator is refused;
--   * users: turning the flag on is refused while the user has a live
--     membership.
-- Both raise TF017. The application refuses the same earlier and with its own
-- answers; these triggers are the backstop for every other path (another
-- role, a script, a future bug).
--
-- Concurrency: the membership trigger takes a FOR SHARE lock on the user's row
-- before it reads the flag, and turning the flag on holds that row's update
-- lock while its trigger reads the memberships, so a membership and the flag
-- arriving at the same moment cannot both commit (READ COMMITTED: whichever
-- waits re-reads what the other committed).
-- =============================================================================

-- Refuse to start from a state that already breaks the rule: nothing is
-- changed for the operator; the count says how many to look at (no e-mails).
DO $$
DECLARE
  v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM venue_members AS m
    JOIN users AS u ON u.id = m.user_id
   WHERE m.deleted_at IS NULL
     AND u.is_platform_admin;
  IF v_count > 0 THEN
    RAISE EXCEPTION
      'A-195: % venue membership(s) of platform administrators exist (not soft-deleted); remove each membership or the platform flag first, then migrate again',
      v_count
      USING ERRCODE = 'TF017';
  END IF;
END
$$;

-- SECURITY DEFINER: the user's row and the memberships must be seen whatever
-- RLS shows the calling role (a venue's context hides other venues' rows and
-- users who are not colleagues).
CREATE FUNCTION tf_venue_members_no_platform_admin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_platform boolean;
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT u.is_platform_admin INTO v_platform
    FROM users AS u
   WHERE u.id = NEW.user_id
   FOR SHARE;
  IF v_platform THEN
    RAISE EXCEPTION 'a platform administrator cannot be a member of a venue'
      USING ERRCODE = 'TF017', TABLE = 'venue_members', COLUMN = 'user_id';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER venue_members_no_platform_admin
  BEFORE INSERT OR UPDATE ON venue_members
  FOR EACH ROW EXECUTE FUNCTION tf_venue_members_no_platform_admin();

CREATE FUNCTION tf_users_platform_admin_not_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM venue_members AS m
     WHERE m.user_id = NEW.id AND m.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'a member of a venue cannot become a platform administrator'
      USING ERRCODE = 'TF017', TABLE = 'users', COLUMN = 'is_platform_admin';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER users_platform_admin_not_member
  BEFORE UPDATE OF is_platform_admin ON users
  FOR EACH ROW
  WHEN (NEW.is_platform_admin AND NOT OLD.is_platform_admin)
  EXECUTE FUNCTION tf_users_platform_admin_not_member();

-- Trigger functions only: nobody calls them directly.
REVOKE ALL ON FUNCTION tf_venue_members_no_platform_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_users_platform_admin_not_member() FROM PUBLIC;
