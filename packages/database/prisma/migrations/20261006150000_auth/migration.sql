-- =============================================================================
-- TableFlow (Lite) - authentication
--
-- PART 1  Prisma-managed structure (hand-written in Prisma's shape; verified by
--         the schema drift test and by `prisma migrate diff` in CI).
-- PART 2  CHECK constraints, triggers, Row Level Security, SECURITY DEFINER
--         functions and grants.
--
-- These are not tenant tables. They belong to a user and are scoped with
-- user_id = app_user_id(). Nothing secret is stored in the clear.
-- =============================================================================

-- =============================================================================
-- PART 1: Prisma-managed structure
-- =============================================================================

-- CreateEnum
CREATE TYPE "mfa_factor_type" AS ENUM ('TOTP');

-- CreateTable
CREATE TABLE "user_credentials" (
    "user_id" UUID NOT NULL,
    "password_hash" TEXT NOT NULL,
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "password_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_credentials_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "user_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "mfa_verified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "absolute_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" TEXT,
    "ip_hash" CHAR(64),
    "user_agent" TEXT,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mfa_factors" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" "mfa_factor_type" NOT NULL DEFAULT 'TOTP',
    "secret_encrypted" TEXT NOT NULL,
    "confirmed_at" TIMESTAMPTZ(3),
    "last_used_step" BIGINT,
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mfa_factors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mfa_recovery_codes" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "code_hash" CHAR(64) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mfa_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_sessions_token_hash_key" ON "user_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "user_sessions_user_id_idx" ON "user_sessions"("user_id");

-- CreateIndex
CREATE INDEX "user_sessions_expires_at_idx" ON "user_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "mfa_factors_user_id_key" ON "mfa_factors"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "mfa_recovery_codes_user_id_code_hash_key" ON "mfa_recovery_codes"("user_id", "code_hash");

-- CreateIndex
CREATE UNIQUE INDEX "password_reset_tokens_token_hash_key" ON "password_reset_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_id_idx" ON "password_reset_tokens"("user_id");

-- CreateIndex
CREATE INDEX "password_reset_tokens_expires_at_idx" ON "password_reset_tokens"("expires_at");

-- AddForeignKey
ALTER TABLE "user_credentials" ADD CONSTRAINT "user_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "mfa_factors" ADD CONSTRAINT "mfa_factors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- =============================================================================
-- PART 2: integrity and security that Prisma cannot model
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 2.1 CHECK constraints
-- -----------------------------------------------------------------------------

ALTER TABLE user_credentials
  -- Only Argon2id PHC strings: a plaintext or weakly hashed password cannot be stored by mistake.
  ADD CONSTRAINT user_credentials_password_hash_format CHECK (password_hash ~ '^\$argon2id\$v=[0-9]+\$m=[0-9]+,t=[0-9]+,p=[0-9]+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$'),
  ADD CONSTRAINT user_credentials_failed_attempts_non_negative CHECK (failed_attempts >= 0);

ALTER TABLE user_sessions
  ADD CONSTRAINT user_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT user_sessions_ip_hash_format CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT user_sessions_expiry_within_absolute CHECK (expires_at <= absolute_expires_at),
  ADD CONSTRAINT user_sessions_absolute_after_creation CHECK (absolute_expires_at > created_at),
  ADD CONSTRAINT user_sessions_revocation_consistent CHECK (revoked_reason IS NULL OR revoked_at IS NOT NULL),
  ADD CONSTRAINT user_sessions_revoked_reason_format CHECK (revoked_reason IS NULL OR revoked_reason ~ '^[a-z_]{1,50}$'),
  ADD CONSTRAINT user_sessions_user_agent_length CHECK (user_agent IS NULL OR char_length(user_agent) <= 512);

ALTER TABLE mfa_factors
  -- iv.ciphertext.tag in base64url: never a bare base32 TOTP secret.
  ADD CONSTRAINT mfa_factors_secret_encrypted_format CHECK (secret_encrypted ~ '^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{22}$'),
  ADD CONSTRAINT mfa_factors_last_used_step_non_negative CHECK (last_used_step IS NULL OR last_used_step >= 0),
  ADD CONSTRAINT mfa_factors_step_only_when_confirmed CHECK (last_used_step IS NULL OR confirmed_at IS NOT NULL),
  -- Second-factor lockout (the protection that still holds when Redis is down).
  ADD CONSTRAINT mfa_factors_failed_attempts_non_negative CHECK (failed_attempts >= 0);

ALTER TABLE mfa_recovery_codes
  ADD CONSTRAINT mfa_recovery_codes_code_hash_format CHECK (code_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE password_reset_tokens
  ADD CONSTRAINT password_reset_tokens_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT password_reset_tokens_expiry_after_creation CHECK (expires_at > created_at);

-- -----------------------------------------------------------------------------
-- 2.2 Triggers
-- -----------------------------------------------------------------------------

-- An authentication row never moves to another user, not even for the owner role.
CREATE FUNCTION tf_prevent_user_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'user_id of %.% is immutable', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'TF002', TABLE = TG_TABLE_NAME, COLUMN = 'user_id';
  END IF;
  RETURN NEW;
END
$$;

-- A session's identity and hard limits never change; a revocation is final.
CREATE FUNCTION tf_user_sessions_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.absolute_expires_at IS DISTINCT FROM OLD.absolute_expires_at THEN
    RAISE EXCEPTION 'immutable session column changed'
      USING ERRCODE = 'TF002', TABLE = 'user_sessions';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked session cannot be changed'
      USING ERRCODE = 'TF002', TABLE = 'user_sessions', COLUMN = 'revoked_at';
  END IF;
  RETURN NEW;
END
$$;

-- A consumed reset token or recovery code stays consumed.
CREATE FUNCTION tf_prevent_unconsume() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.used_at IS NOT NULL THEN
    RAISE EXCEPTION '% row is already used and cannot change', TG_TABLE_NAME
      USING ERRCODE = 'TF002', TABLE = TG_TABLE_NAME, COLUMN = 'used_at';
  END IF;
  RETURN NEW;
END
$$;

-- A confirmed factor is fixed: its secret cannot be swapped, it cannot be
-- "unconfirmed", and the accepted time step only moves forward (replay
-- protection holds even if application code forgets its WHERE clause).
CREATE FUNCTION tf_mfa_factors_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.confirmed_at IS NOT NULL
     AND (NEW.secret_encrypted IS DISTINCT FROM OLD.secret_encrypted
          OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
          OR NEW.type IS DISTINCT FROM OLD.type) THEN
    RAISE EXCEPTION 'a confirmed MFA factor cannot be replaced'
      USING ERRCODE = 'TF002', TABLE = 'mfa_factors';
  END IF;
  IF OLD.last_used_step IS NOT NULL
     AND (NEW.last_used_step IS NULL OR NEW.last_used_step < OLD.last_used_step) THEN
    RAISE EXCEPTION 'MFA time step cannot move backwards'
      USING ERRCODE = 'TF002', TABLE = 'mfa_factors', COLUMN = 'last_used_step';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER mfa_factors_before_update
  BEFORE UPDATE ON mfa_factors
  FOR EACH ROW EXECUTE FUNCTION tf_mfa_factors_before_update();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_credentials', 'mfa_factors'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at()',
      t || '_set_updated_at', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'user_credentials', 'user_sessions', 'mfa_factors', 'mfa_recovery_codes', 'password_reset_tokens'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OF user_id ON %I FOR EACH ROW EXECUTE FUNCTION tf_prevent_user_change()',
      t || '_user_immutable', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['mfa_recovery_codes', 'password_reset_tokens'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION tf_prevent_unconsume()',
      t || '_single_use', t);
  END LOOP;
END
$$;

CREATE TRIGGER user_sessions_before_update
  BEFORE UPDATE ON user_sessions
  FOR EACH ROW EXECUTE FUNCTION tf_user_sessions_before_update();

-- -----------------------------------------------------------------------------
-- 2.3 Row Level Security: a user's authentication data is visible to that user only
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_credentials', 'user_sessions', 'mfa_factors', 'mfa_recovery_codes', 'password_reset_tokens'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY own_rows ON %I FOR ALL '
      'USING (user_id = (SELECT app_user_id())) '
      'WITH CHECK (user_id = (SELECT app_user_id()))', t);
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- 2.4 SECURITY DEFINER functions (the only authentication queries without a context)
-- -----------------------------------------------------------------------------

-- Login lookup. Returns the password hash: the caller must already hold the
-- runtime role, and the hash is Argon2id.
CREATE FUNCTION auth_find_user_by_email(p_email text)
RETURNS TABLE (
  user_id uuid,
  email text,
  name text,
  status user_status,
  is_platform_admin boolean,
  password_hash text,
  failed_attempts integer,
  locked_until timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.name, u.status, u.is_platform_admin,
         c.password_hash, COALESCE(c.failed_attempts, 0), c.locked_until
  FROM users AS u
  LEFT JOIN user_credentials AS c ON c.user_id = u.id
  WHERE u.email = lower(btrim(p_email))
    AND u.deleted_at IS NULL
$$;

-- Session lookup for every authenticated request. Also answers whether the
-- user's current roles require a second factor and whether one is enrolled,
-- so the MFA rule is decided by the database, on live data.
CREATE FUNCTION auth_resolve_session(p_token_hash text)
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
         u.is_platform_admin OR EXISTS (
           SELECT 1 FROM venue_members AS m
           WHERE m.user_id = u.id
             AND m.role IN ('OWNER', 'MANAGER')
             AND m.status = 'ACTIVE'
             AND m.deleted_at IS NULL
         ),
         EXISTS (
           SELECT 1 FROM mfa_factors AS f
           WHERE f.user_id = u.id AND f.confirmed_at IS NOT NULL
         )
  FROM user_sessions AS s
  JOIN users AS u ON u.id = s.user_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;

-- Creates a user with credentials (accepting an invitation). Never grants
-- platform administration. A duplicate e-mail raises unique_violation (23505).
CREATE FUNCTION auth_create_user(p_id uuid, p_email text, p_name text, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO users (id, email, name) VALUES (p_id, lower(btrim(p_email)), btrim(p_name));
  INSERT INTO user_credentials (user_id, password_hash) VALUES (p_id, p_password_hash);
  RETURN p_id;
END
$$;

-- Atomically consumes a password reset token. Returns the user id, or NULL
-- when the token is unknown, expired or already used. Two concurrent calls
-- with the same token: exactly one gets the user id.
CREATE FUNCTION auth_consume_reset_token(p_token_hash text)
RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE password_reset_tokens AS t
     SET used_at = now()
   WHERE p_token_hash ~ '^[0-9a-f]{64}$'
     AND t.token_hash = p_token_hash::bpchar
     AND t.used_at IS NULL
     AND t.expires_at > now()
  RETURNING t.user_id
$$;

-- Retention job. Sessions are kept 30 days after they ended (for incident
-- investigation), reset tokens 7 days after expiry. Returns what was removed.
CREATE FUNCTION cleanup_expired_auth()
RETURNS TABLE (sessions_deleted bigint, reset_tokens_deleted bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sessions bigint;
  v_tokens bigint;
BEGIN
  DELETE FROM user_sessions AS s
   WHERE LEAST(s.expires_at, s.absolute_expires_at, COALESCE(s.revoked_at, 'infinity'::timestamptz))
         < now() - interval '30 days';
  GET DIAGNOSTICS v_sessions = ROW_COUNT;

  DELETE FROM password_reset_tokens AS t
   WHERE t.expires_at < now() - interval '7 days';
  GET DIAGNOSTICS v_tokens = ROW_COUNT;

  RETURN QUERY SELECT v_sessions, v_tokens;
END
$$;

-- -----------------------------------------------------------------------------
-- 2.5 Privileges of the runtime role
-- -----------------------------------------------------------------------------

REVOKE ALL ON user_credentials, user_sessions, mfa_factors, mfa_recovery_codes, password_reset_tokens FROM PUBLIC;
REVOKE ALL ON user_credentials, user_sessions, mfa_factors, mfa_recovery_codes, password_reset_tokens FROM tableflow_app;

-- Credentials are created only by auth_create_user(). Never DELETE: sessions
-- are revoked, tokens and codes are consumed, cleanup_expired_auth() purges.
GRANT SELECT, UPDATE ON user_credentials TO tableflow_app;
GRANT SELECT, INSERT, UPDATE ON user_sessions, mfa_factors, mfa_recovery_codes, password_reset_tokens TO tableflow_app;

REVOKE ALL ON FUNCTION auth_find_user_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_resolve_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_create_user(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_consume_reset_token(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION cleanup_expired_auth() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_find_user_by_email(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION auth_resolve_session(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION auth_create_user(uuid, text, text, text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION auth_consume_reset_token(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION cleanup_expired_auth() TO tableflow_app;
