-- A-201 part 1, EXPAND: the reason of a cancellation the guest may see, as a
-- closed code. The free text `cancel_reason` stays as it is and only staff
-- ever see it.
--
-- Additive only: two nullable columns and row CHECKs that hold for every row
-- already there (old cancellations keep NULL; the guest reads "Otkazano.
-- Molimo, obratite se konobaru."). Requiring a code on every new
-- cancellation is the CONTRACT step of a later release (a rule in
-- tf_orders_before_update, so that historical rows stay valid).
--
-- TEXT with a CHECK, not a Postgres enum: a code can be added later by
-- replacing one CHECK, without ALTER TYPE. The list mirrors
-- CANCEL_REASON_CODES in packages/types (a test holds them equal). A code is
-- never renamed or removed: an old order keeps it.

ALTER TABLE "orders" ADD COLUMN "cancel_reason_code" TEXT;
ALTER TABLE "order_status_history" ADD COLUMN "reason_code" TEXT;

ALTER TABLE orders
  -- A known code, and only on a cancelled order (as cancel_reason).
  ADD CONSTRAINT orders_cancel_reason_code_valid CHECK (
    cancel_reason_code IS NULL
    OR (status = 'CANCELLED'
        AND cancel_reason_code IN ('SOLD_OUT', 'NOT_SERVING_NOW', 'DUPLICATE', 'ASK_STAFF', 'OTHER'))
  ),
  -- OTHER says nothing to the guest, so staff must say why (rejecting or cancelling).
  ADD CONSTRAINT orders_cancel_reason_other_needs_text CHECK (
    cancel_reason_code IS DISTINCT FROM 'OTHER' OR cancel_reason IS NOT NULL
  );

ALTER TABLE order_status_history
  ADD CONSTRAINT order_status_history_reason_code_valid CHECK (
    reason_code IS NULL
    OR (to_status = 'CANCELLED'
        AND reason_code IN ('SOLD_OUT', 'NOT_SERVING_NOW', 'DUPLICATE', 'ASK_STAFF', 'OTHER'))
  ),
  ADD CONSTRAINT order_status_history_reason_other_needs_text CHECK (
    reason_code IS DISTINCT FROM 'OTHER' OR reason IS NOT NULL
  );

-- Grants: orders and order_status_history are granted table-wide to the
-- runtime role (UPDATE on orders, INSERT on the history), so the new columns
-- need no grant of their own.
