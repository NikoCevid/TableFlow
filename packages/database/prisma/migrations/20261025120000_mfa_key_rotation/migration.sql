-- Phase 13: rotation of MFA_ENCRYPTION_KEY (A-171).
--
-- 1. Stored secrets may carry the id of the key that encrypted them:
--      v2.<16 hex key id>.<iv>.<ciphertext>.<tag>     (new)
--      <iv>.<ciphertext>.<tag>                        (v1, still accepted)
-- 2. A confirmed factor stays fixed for the APPLICATION (the runtime role
--    still cannot swap a secret), but the table's owner may rewrite the
--    envelope during a key rotation (`ops reencrypt-mfa`): only the envelope,
--    nothing else of the row. The owner can alter the table anyway; this only
--    makes the maintenance path explicit and narrow.

ALTER TABLE mfa_factors DROP CONSTRAINT mfa_factors_secret_encrypted_format;
ALTER TABLE mfa_factors
  ADD CONSTRAINT mfa_factors_secret_encrypted_format CHECK (
    secret_encrypted ~ '^(v2\.[0-9a-f]{16}\.)?[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{22}$'
  );

CREATE OR REPLACE FUNCTION tf_mfa_factors_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  is_owner boolean := pg_has_role(current_user,
    (SELECT relowner FROM pg_class WHERE oid = TG_RELID), 'USAGE');
BEGIN
  IF OLD.confirmed_at IS NOT NULL
     AND (NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
          OR NEW.type IS DISTINCT FROM OLD.type
          OR (NEW.secret_encrypted IS DISTINCT FROM OLD.secret_encrypted AND NOT is_owner)) THEN
    RAISE EXCEPTION 'a confirmed MFA factor cannot be replaced'
      USING ERRCODE = 'TF002', TABLE = 'mfa_factors';
  END IF;
  IF OLD.last_used_step IS NOT NULL
     AND (NEW.last_used_step IS NULL OR NEW.last_used_step < OLD.last_used_step) THEN
    RAISE EXCEPTION 'MFA time step cannot move backwards'
      USING ERRCODE = 'TF002', TABLE = 'mfa_factors', COLUMN = 'last_used_step';
  END IF;
  RETURN NEW;
END;
$$;
