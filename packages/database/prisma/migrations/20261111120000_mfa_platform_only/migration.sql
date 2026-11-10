-- =============================================================================
-- A second factor is required only of platform administrators (A-192,
-- replacing specification 7.4). Additive.
--
-- 1. auth_resolve_session(): role_requires_mfa is now the platform flag alone;
--    owners and managers sign in with e-mail and password. A factor anyone
--    enrolled keeps working: an enrolled factor is always asked for (the API
--    decides that on mfa_enrolled, not on this column).
-- 2. auth_disable_mfa(): a person turns their own optional factor off. The
--    runtime role never deletes from the auth tables, so this one function
--    does, for the user of the transaction only (app.user_id), never for a
--    platform administrator. The API checks the password and a current code
--    first, in the same transaction.
-- =============================================================================

CREATE OR REPLACE FUNCTION auth_resolve_session(p_token_hash text)
RETURNS TABLE (
  session_id uuid,
  user_id uuid,
  email text,
  name text,
  user_status user_status,
  user_deleted boolean,
  is_platform_admin boolean,
  created_at timestamptz,
  last_seen_at timestamptz,
  expires_at timestamptz,
  absolute_expires_at timestamptz,
  revoked_at timestamptz,
  mfa_verified_at timestamptz,
  role_requires_mfa boolean,
  mfa_enrolled boolean
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, u.id, u.email, u.name, u.status, u.deleted_at IS NOT NULL, u.is_platform_admin,
         s.created_at, s.last_seen_at, s.expires_at, s.absolute_expires_at, s.revoked_at,
         s.mfa_verified_at,
         u.is_platform_admin,
         EXISTS (
           SELECT 1 FROM mfa_factors AS f
           WHERE f.user_id = u.id AND f.confirmed_at IS NOT NULL
         )
  FROM user_sessions AS s
  JOIN users AS u ON u.id = s.user_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;

CREATE FUNCTION auth_disable_mfa() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid := app_user_id();
  v_platform boolean;
  v_codes integer;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'mfa: no user in this transaction' USING ERRCODE = '42501';
  END IF;
  SELECT u.is_platform_admin INTO v_platform
    FROM users AS u
   WHERE u.id = v_user_id AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
   FOR UPDATE;
  IF v_platform IS NULL THEN
    RAISE EXCEPTION 'mfa: no such active user' USING ERRCODE = '42501';
  END IF;
  IF v_platform THEN
    RAISE EXCEPTION 'mfa: required for a platform administrator' USING ERRCODE = 'TF015';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM mfa_factors AS f WHERE f.user_id = v_user_id AND f.confirmed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'mfa: no second factor to turn off' USING ERRCODE = 'TF016';
  END IF;

  DELETE FROM mfa_recovery_codes WHERE user_id = v_user_id;
  GET DIAGNOSTICS v_codes = ROW_COUNT;
  DELETE FROM mfa_factors WHERE user_id = v_user_id;
  RETURN v_codes;
END
$$;

REVOKE ALL ON FUNCTION auth_disable_mfa() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_disable_mfa() TO tableflow_app;
