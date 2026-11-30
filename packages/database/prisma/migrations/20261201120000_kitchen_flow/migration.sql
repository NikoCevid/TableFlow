-- =============================================================================
-- A-205 phase 2a: the kitchen flow.
--
-- 1. An order keeps the flow it was created with: `orders.kitchen_flow` is set
--    when the order is made (the venue has the feature) and never changes, so
--    turning the feature on or off changes only new orders. A café's orders
--    are all `false`: A-182 exactly.
-- 2. A kitchen step done by an OWNER or MANAGER from the board (the kitchen
--    tablet is down) is marked in the status history: `outside_kitchen`.
-- 3. The board's list gains one indexed branch: unfinished kitchen orders.
--    Every existing order is a café order, so the partial index starts empty
--    (a plain CREATE INDEX, like the board's other two, A-182).
-- 4. Rollout: every venue that has `kitchen_flow` or `stations` on (the
--    restaurant profile of phase 1) has them turned off, with one SYSTEM audit
--    entry per venue. The platform turns them on per restaurant once it is
--    ready. Nothing starts working silently.
-- =============================================================================

ALTER TABLE orders ADD COLUMN kitchen_flow BOOLEAN NOT NULL DEFAULT false;

-- The runtime role has no UPDATE privilege on the column; this holds for
-- everyone else too.
CREATE FUNCTION tf_orders_kitchen_flow_fixed() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.kitchen_flow IS DISTINCT FROM OLD.kitchen_flow THEN
    RAISE EXCEPTION 'an order keeps the flow it was created with'
      USING ERRCODE = 'TF002', TABLE = 'orders', COLUMN = 'kitchen_flow';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tf_orders_kitchen_flow_fixed() FROM PUBLIC;

CREATE TRIGGER orders_kitchen_flow_fixed
  BEFORE UPDATE OF kitchen_flow ON orders
  FOR EACH ROW EXECUTE FUNCTION tf_orders_kitchen_flow_fixed();

ALTER TABLE order_status_history ADD COLUMN outside_kitchen BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE order_status_history ADD CONSTRAINT order_status_history_outside_kitchen_valid
  CHECK (NOT outside_kitchen OR to_status IN ('IN_PREPARATION', 'READY'));

-- The board: kitchen orders stay until served or cancelled (not A-182's 15 minutes).
CREATE INDEX "orders_board_kitchen_idx" ON "orders"("venue_id", "id")
  WHERE kitchen_flow AND status IN ('CONFIRMED', 'IN_PREPARATION', 'READY');

-- Rollout of the features already on (phase 1's restaurant profile).
WITH removed AS (
  DELETE FROM venue_features
   WHERE feature IN ('kitchen_flow', 'stations')
  RETURNING venue_id, feature
)
INSERT INTO audit_logs (id, venue_id, actor_type, action, entity_type, entity_id, after, created_at)
SELECT tf_uuidv7(), r.venue_id, 'SYSTEM', 'venue.feature_disabled', 'venue', r.venue_id,
       jsonb_build_object('reason', 'phase_2_rollout', 'removed', jsonb_agg(r.feature ORDER BY r.feature)),
       now()
  FROM removed AS r
 GROUP BY r.venue_id;
