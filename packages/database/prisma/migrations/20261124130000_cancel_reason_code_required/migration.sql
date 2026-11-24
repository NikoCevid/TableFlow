-- =============================================================================
-- A-201 part 1, CONTRACT: a reason code is required on every cancellation.
--
-- The expand release (20261122120000_cancel_reason_codes) added the code and
-- let the API accept a cancellation without one. From now on a move into
-- CANCELLED without cancel_reason_code is refused with TF018 (TF009, the code
-- named in the draft, was already IMAGE_NOT_READY).
--
-- It is a rule of the TRANSITION, in tf_orders_before_update, not a CHECK:
-- orders cancelled before the codes keep NULL and stay valid, and a terminal
-- order is frozen anyway (TF004). Approved to go out right after the expand
-- step, because no staging or production database exists yet (Q-18).
--
-- The function is the one of 20261124120000_order_notes_redaction with this
-- one rule added in step 4.
-- =============================================================================

CREATE OR REPLACE FUNCTION tf_orders_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- 0. Redaction (A-201 part 4). Only guest_note (to NULL), notes_redacted_at
  --    (NULL to set) and notes_redaction_reason differ from the old row, and
  --    the order was not redacted before. Allowed in every status, terminal
  --    ones included. It is not a workflow step: no version step, no
  --    updated_at, no outbox event. The rows are compared whole, so a column
  --    added later is protected without editing this branch.
  IF OLD.notes_redacted_at IS NULL
     AND NEW.notes_redacted_at IS NOT NULL
     AND NEW.notes_redaction_reason IS NOT NULL
     AND NEW.guest_note IS NULL
     AND (to_jsonb(NEW) - ARRAY['guest_note', 'notes_redacted_at', 'notes_redaction_reason'])
       = (to_jsonb(OLD) - ARRAY['guest_note', 'notes_redacted_at', 'notes_redaction_reason']) THEN
    NEW.notes_redacted_at := now();
    RETURN NEW;
  END IF;

  -- 1. Identity, pricing, placement and notes never change after creation.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
     OR NEW.table_id IS DISTINCT FROM OLD.table_id
     OR NEW.guest_session_id IS DISTINCT FROM OLD.guest_session_id
     OR NEW.business_date IS DISTINCT FROM OLD.business_date
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.total_gross IS DISTINCT FROM OLD.total_gross
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.guest_note IS DISTINCT FROM OLD.guest_note
     OR NEW.notes_redacted_at IS DISTINCT FROM OLD.notes_redacted_at
     OR NEW.notes_redaction_reason IS DISTINCT FROM OLD.notes_redaction_reason
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable order column changed'
      USING ERRCODE = 'TF002', TABLE = 'orders';
  END IF;

  -- 2. Terminal orders are frozen completely.
  IF OLD.status IN ('DELIVERED', 'CANCELLED') THEN
    RAISE EXCEPTION 'order is % and can no longer change', OLD.status
      USING ERRCODE = 'TF004', TABLE = 'orders';
  END IF;

  -- 3. Compare-and-swap: every update is exactly one version step.
  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'order version conflict'
      USING ERRCODE = '40001', TABLE = 'orders', COLUMN = 'version';
  END IF;

  -- 4. State machine.
  IF NEW.status <> OLD.status THEN
    IF NOT tf_order_transition_allowed(OLD.status, NEW.status) THEN
      RAISE EXCEPTION 'order transition % -> % is not allowed', OLD.status, NEW.status
        USING ERRCODE = 'TF003', TABLE = 'orders', COLUMN = 'status';
    END IF;
    -- Cancelling an order the venue already accepted needs a reason.
    IF NEW.status = 'CANCELLED'
       AND OLD.status IN ('CONFIRMED', 'IN_PREPARATION', 'READY')
       AND (NEW.cancel_reason IS NULL OR btrim(NEW.cancel_reason) = '') THEN
      RAISE EXCEPTION 'cancel_reason is required when cancelling an accepted order'
        USING ERRCODE = 'TF007', TABLE = 'orders', COLUMN = 'cancel_reason';
    END IF;
    -- A-201 CONTRACT: every move into CANCELLED says what the guest is told.
    IF NEW.status = 'CANCELLED' AND NEW.cancel_reason_code IS NULL THEN
      RAISE EXCEPTION 'cancel_reason_code is required when cancelling an order'
        USING ERRCODE = 'TF018', TABLE = 'orders', COLUMN = 'cancel_reason_code';
    END IF;
  END IF;

  -- 5. An acknowledgement is recorded once.
  IF OLD.acknowledged_at IS NOT NULL
     AND (NEW.acknowledged_at IS DISTINCT FROM OLD.acknowledged_at
          OR NEW.acknowledged_by_user_id IS DISTINCT FROM OLD.acknowledged_by_user_id) THEN
    RAISE EXCEPTION 'order acknowledgement is immutable once recorded'
      USING ERRCODE = 'TF002', TABLE = 'orders';
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END
$$;
