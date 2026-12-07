-- =============================================================================
-- A-213 B16: one person, several roles in a venue (an owner who also waits
-- tables). A membership's roles are `venue_members.roles`; an invitation's are
-- `venue_invitations.roles`. Permissions are the union of the roles' (the
-- matrix in packages/shared is unchanged).
--
-- EXPAND step (forward only). `role` stays for this release as a compatibility
-- column the database keeps in step: it always holds the "primary" role (OWNER
-- when the roles include it, else WAITER), and a writer that still sets only
-- `role` (an API instance of the previous release during a rolling deploy)
-- sets `roles` to that one role. The CONTRACT step, a later migration, drops
-- `role` and the triggers once no reader is left (docs/DECISIONS.md A-213).
-- =============================================================================

-- Roles are a non-empty set: at least one, none twice, no NULL.
CREATE FUNCTION tf_roles_valid(p_roles member_role[])
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
SET search_path = public, pg_temp
AS $$
  SELECT cardinality(p_roles) >= 1
     AND array_position(p_roles, NULL) IS NULL
     AND cardinality(p_roles) = (SELECT count(DISTINCT r) FROM unnest(p_roles) AS r)
$$;

-- The one role older readers see.
CREATE FUNCTION tf_primary_role(p_roles member_role[])
RETURNS member_role
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN 'OWNER'::member_role = ANY (p_roles) THEN 'OWNER'::member_role
              ELSE 'WAITER'::member_role END
$$;

-- Keeps `roles` and `role` in step, whichever of them the writer set.
CREATE FUNCTION tf_roles_sync()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.roles IS NULL THEN
      NEW.roles := ARRAY[NEW.role];
    END IF;
  ELSIF NEW.roles IS NOT DISTINCT FROM OLD.roles AND NEW.role IS DISTINCT FROM OLD.role THEN
    -- Only `role` was written (a previous release): it is the whole set.
    NEW.roles := ARRAY[NEW.role];
  END IF;
  -- Catalogue order, each once (the CHECK refuses an empty set).
  NEW.roles := ARRAY(
    SELECT r FROM unnest(NEW.roles) AS r WHERE r IS NOT NULL GROUP BY r ORDER BY r
  );
  IF cardinality(NEW.roles) > 0 THEN
    NEW.role := tf_primary_role(NEW.roles);
  END IF;
  RETURN NEW;
END
$$;

-- The CHECK constraints call them as whoever writes the row.
REVOKE ALL ON FUNCTION tf_roles_valid(member_role[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tf_roles_valid(member_role[]) TO tableflow_app;
REVOKE ALL ON FUNCTION tf_primary_role(member_role[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tf_primary_role(member_role[]) TO tableflow_app;
REVOKE ALL ON FUNCTION tf_roles_sync() FROM PUBLIC;

ALTER TABLE venue_members ADD COLUMN roles member_role[];
UPDATE venue_members SET roles = ARRAY[role];
ALTER TABLE venue_members
  ALTER COLUMN roles SET NOT NULL,
  ALTER COLUMN role SET DEFAULT 'WAITER',
  ADD CONSTRAINT venue_members_roles_valid CHECK (tf_roles_valid(roles));
CREATE TRIGGER venue_members_roles_sync
  BEFORE INSERT OR UPDATE OF role, roles ON venue_members
  FOR EACH ROW EXECUTE FUNCTION tf_roles_sync();

ALTER TABLE venue_invitations ADD COLUMN roles member_role[];
UPDATE venue_invitations SET roles = ARRAY[role];
ALTER TABLE venue_invitations
  ALTER COLUMN roles SET NOT NULL,
  ALTER COLUMN role SET DEFAULT 'WAITER',
  ADD CONSTRAINT venue_invitations_roles_valid CHECK (tf_roles_valid(roles));
CREATE TRIGGER venue_invitations_roles_sync
  BEFORE INSERT OR UPDATE OF role, roles ON venue_invitations
  FOR EACH ROW EXECUTE FUNCTION tf_roles_sync();

-- An invitation's roles, before accepting it (the previous release reads `role`).
DROP FUNCTION resolve_invitation(text);
CREATE FUNCTION resolve_invitation(p_token_hash text)
RETURNS TABLE (
  invitation_id uuid,
  venue_id uuid,
  venue_name text,
  venue_status venue_status,
  email text,
  role member_role,
  roles member_role[],
  expires_at timestamptz,
  accepted_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, i.venue_id, v.name, v.status, i.email, i.role, i.roles,
         i.expires_at, i.accepted_at, i.revoked_at
  FROM venue_invitations AS i
  JOIN venues AS v ON v.id = i.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND i.token_hash = p_token_hash::bpchar
$$;
REVOKE ALL ON FUNCTION resolve_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_invitation(text) TO tableflow_app;
