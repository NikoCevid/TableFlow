-- =============================================================================
-- A-204: security notifications by e-mail, a compensating control of A-192.
--
-- An OWNER or a MANAGER (who need no second factor since A-192) is told by
-- e-mail of a sign-in from a new device, a changed password, and a second
-- factor turned on or off. The notification is written in the SAME
-- transaction as the event (a transactional outbox): it exists exactly when
-- the event happened. The API sends it after the commit, and sweeps what a
-- crash or a failed delivery left behind (at least once, with a lease).
--
-- A row holds no address, no IP, no token and no user agent: the user, the
-- kind, the general kind of device (a closed list) and the time. The address
-- is read when the mail is sent. Rows are removed 30 days after the event.
-- =============================================================================

CREATE TABLE "security_notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "device" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "security_notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "security_notifications_user_id_idx" ON "security_notifications"("user_id");
-- The delivery's scan: what is not sent yet.
CREATE INDEX "security_notifications_pending_idx" ON "security_notifications"("occurred_at")
  WHERE sent_at IS NULL;

ALTER TABLE "security_notifications" ADD CONSTRAINT "security_notifications_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE security_notifications
  ADD CONSTRAINT security_notifications_kind_valid
    CHECK (kind IN ('NEW_DEVICE', 'PASSWORD_CHANGED', 'MFA_ENABLED', 'MFA_DISABLED')),
  ADD CONSTRAINT security_notifications_device_valid
    CHECK (device ~ '^(computer|phone|tablet|other)/(chrome|edge|firefox|safari|opera|samsung|other)$'),
  ADD CONSTRAINT security_notifications_attempts_valid CHECK (attempts BETWEEN 0 AND 100),
  ADD CONSTRAINT security_notifications_sent_after_claim
    CHECK (sent_at IS NULL OR claimed_at IS NOT NULL);

-- A user's own rows only, like every authentication table.
ALTER TABLE security_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON security_notifications FOR ALL
  USING (user_id = (SELECT app_user_id()))
  WITH CHECK (user_id = (SELECT app_user_id()));

-- The runtime role writes them with the event and may read its user's own
-- rows (RLS); it never changes or deletes them (the two functions below do).
REVOKE ALL ON security_notifications FROM PUBLIC;
GRANT SELECT, INSERT ON security_notifications TO tableflow_app;
REVOKE ALL ON security_notifications FROM tableflow_worker;

-- A new row is unsent and unclaimed.
CREATE FUNCTION tf_security_notifications_before_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.claimed_at IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.attempts <> 0 THEN
    RAISE EXCEPTION 'a new security notification is unsent'
      USING ERRCODE = 'TF005', TABLE = 'security_notifications';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER security_notifications_before_insert
  BEFORE INSERT ON security_notifications
  FOR EACH ROW EXECUTE FUNCTION tf_security_notifications_before_insert();

-- Claims up to p_limit unsent notifications for delivery (no context needed:
-- delivery is not a request of their user). A claim is a lease of 5 minutes:
-- a delivery that died is taken again afterwards; after 5 attempts, or a day
-- after the event, it is given up. Users who are disabled, deleted or
-- pseudonymised get nothing. Also removes rows older than 30 days.
CREATE FUNCTION auth_claim_security_notifications(p_limit integer)
RETURNS TABLE (id uuid, email text, kind text, device text, occurred_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'auth_claim_security_notifications: a limit of 1..500' USING ERRCODE = '22023';
  END IF;

  DELETE FROM security_notifications AS n
   WHERE n.id IN (
     SELECT o.id FROM security_notifications AS o
      WHERE o.occurred_at < now() - interval '30 days'
      LIMIT 1000);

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

-- Marks a claimed notification as sent, once.
CREATE FUNCTION auth_mark_security_notification_sent(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE security_notifications AS n
     SET sent_at = now()
   WHERE n.id = p_id AND n.sent_at IS NULL AND n.claimed_at IS NOT NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END
$$;

REVOKE ALL ON FUNCTION auth_claim_security_notifications(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_mark_security_notification_sent(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_security_notifications_before_insert() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_claim_security_notifications(integer) TO tableflow_app;
GRANT EXECUTE ON FUNCTION auth_mark_security_notification_sent(uuid) TO tableflow_app;
