-- =============================================================================
-- Staff and login links (A-189, phase E3). Additive.
--
-- "Nova prijava": a platform administrator gives a person of one venue a new
-- single-use link to set their password (the link is a password reset token
-- valid 24 hours). Reset tokens and sessions are a user's own rows (RLS
-- own_rows), so this goes through one SECURITY DEFINER function that holds the
-- fence: only for a platform administrator, only for an active member of the
-- venue named, never for a platform administrator, never for someone who
-- belongs to any other venue. It retires the person's older links and ends
-- every session of theirs, in the same transaction.
-- =============================================================================

ALTER TABLE "password_reset_tokens" ADD COLUMN "issued_by_user_id" UUID;
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_issued_by_user_id_fkey"
  FOREIGN KEY ("issued_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "password_reset_tokens_issued_by_user_id_idx" ON "password_reset_tokens"("issued_by_user_id");

CREATE FUNCTION platform_issue_login_link(
  p_venue_id uuid,
  p_member_id uuid,
  p_token_hash text,
  p_now timestamptz,
  p_expires_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_platform boolean;
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_expires_at IS NULL OR p_now IS NULL OR p_expires_at <= p_now
     OR p_expires_at > p_now + interval '24 hours' THEN
    RAISE EXCEPTION 'invalid login link' USING ERRCODE = '22023';
  END IF;

  SELECT m.user_id INTO v_user_id
    FROM venue_members AS m
   WHERE m.id = p_member_id AND m.venue_id = p_venue_id
     AND m.status = 'ACTIVE' AND m.deleted_at IS NULL;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'login link: no such active member of this venue' USING ERRCODE = 'TF012';
  END IF;

  -- The person's row is locked: two links at once cannot both stay valid.
  SELECT u.is_platform_admin INTO v_platform
    FROM users AS u
   WHERE u.id = v_user_id AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
   FOR UPDATE;
  IF v_platform IS NULL THEN
    RAISE EXCEPTION 'login link: no such active member of this venue' USING ERRCODE = 'TF012';
  END IF;
  IF v_platform THEN
    RAISE EXCEPTION 'login link: never for a platform administrator' USING ERRCODE = 'TF013';
  END IF;
  IF EXISTS (
    SELECT 1 FROM venue_members AS o
     WHERE o.user_id = v_user_id AND o.venue_id <> p_venue_id AND o.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'login link: the person belongs to another venue too' USING ERRCODE = 'TF014';
  END IF;

  UPDATE password_reset_tokens SET used_at = p_now
   WHERE user_id = v_user_id AND used_at IS NULL;
  INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at, issued_by_user_id)
  VALUES (tf_uuidv7(), v_user_id, p_token_hash, p_expires_at, p_now, (SELECT app_user_id()));
  UPDATE user_sessions SET revoked_at = p_now, revoked_reason = 'login_reset'
   WHERE user_id = v_user_id AND revoked_at IS NULL;
  RETURN v_user_id;
END
$$;

REVOKE ALL ON FUNCTION platform_issue_login_link(uuid, uuid, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_issue_login_link(uuid, uuid, text, timestamptz, timestamptz) TO tableflow_app;
