-- =============================================================================
-- A-213 B16, CONTRACT step (forward only). The expand step
-- (20261208120000_member_roles) kept `role` beside `roles` for one release.
-- No reader of `role` is left (no staging or production ran the previous
-- release), so it goes, from members and invitations alike. Behaviour is
-- unchanged: permissions were already the union of `roles`.
--
-- What stays: `roles` is a non-empty set (CHECK tf_roles_valid) kept in
-- catalogue order by a trigger, so every reader sees one spelling of a set.
-- =============================================================================

DROP TRIGGER venue_members_roles_sync ON venue_members;
DROP TRIGGER venue_invitations_roles_sync ON venue_invitations;
DROP FUNCTION tf_roles_sync();
DROP FUNCTION tf_primary_role(member_role[]);

-- Catalogue order, each once (the CHECK refuses an empty set or a NULL).
CREATE FUNCTION tf_roles_sort()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.roles IS NOT NULL THEN
    NEW.roles := ARRAY(
      SELECT r FROM unnest(NEW.roles) AS r WHERE r IS NOT NULL GROUP BY r ORDER BY r
    );
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tf_roles_sort() FROM PUBLIC;

CREATE TRIGGER venue_members_roles_sort
  BEFORE INSERT OR UPDATE OF roles ON venue_members
  FOR EACH ROW EXECUTE FUNCTION tf_roles_sort();
CREATE TRIGGER venue_invitations_roles_sort
  BEFORE INSERT OR UPDATE OF roles ON venue_invitations
  FOR EACH ROW EXECUTE FUNCTION tf_roles_sort();

-- An invitation's roles, before accepting it: `role` is no longer returned.
DROP FUNCTION resolve_invitation(text);
CREATE FUNCTION resolve_invitation(p_token_hash text)
RETURNS TABLE (
  invitation_id uuid,
  venue_id uuid,
  venue_name text,
  venue_status venue_status,
  email text,
  roles member_role[],
  expires_at timestamptz,
  accepted_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, i.venue_id, v.name, v.status, i.email, i.roles,
         i.expires_at, i.accepted_at, i.revoked_at
  FROM venue_invitations AS i
  JOIN venues AS v ON v.id = i.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND i.token_hash = p_token_hash::bpchar
$$;
REVOKE ALL ON FUNCTION resolve_invitation(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_invitation(text) TO tableflow_app;

ALTER TABLE venue_members DROP COLUMN role;
ALTER TABLE venue_invitations DROP COLUMN role;
