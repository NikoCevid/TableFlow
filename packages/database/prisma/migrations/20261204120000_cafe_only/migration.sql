-- =============================================================================
-- A-208: TableFlow is for cafés and bars only. Undoes A-205's two migrations
-- (20261130120000_venue_types, 20261201120000_kitchen_flow), which stay as
-- they are: the schema returns to what it was before A-205 (checked by
-- cafe-only-drift.test.ts against a database migrated up to
-- 20261125120000_security_notifications_cleanup).
--
-- A café never makes a kitchen order nor a kitchen step outside the kitchen.
-- If a database has one, this migration refuses: dropping the columns would
-- silently erase part of an append-only history.
--
-- Audit entries already written for venue types and features stay
-- (audit_logs is append-only); nothing reads them but the audit view.
-- =============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM orders WHERE kitchen_flow) THEN
    RAISE EXCEPTION 'A-208: kitchen orders exist; this database cannot go back to a café-only schema'
      USING ERRCODE = 'TF002';
  END IF;
  IF EXISTS (SELECT 1 FROM order_status_history WHERE outside_kitchen) THEN
    RAISE EXCEPTION 'A-208: kitchen steps outside the kitchen exist; this database cannot go back to a café-only schema'
      USING ERRCODE = 'TF002';
  END IF;
END
$$;

-- 20261201120000_kitchen_flow, in reverse.
DROP INDEX "orders_board_kitchen_idx";
DROP TRIGGER orders_kitchen_flow_fixed ON orders;
DROP FUNCTION tf_orders_kitchen_flow_fixed();
ALTER TABLE orders DROP COLUMN kitchen_flow;
ALTER TABLE order_status_history DROP CONSTRAINT order_status_history_outside_kitchen_valid;
ALTER TABLE order_status_history DROP COLUMN outside_kitchen;

-- 20261130120000_venue_types, in reverse.
DROP FUNCTION platform_set_venue_feature(uuid, text, boolean);
DROP FUNCTION platform_set_venue_type(uuid, text);
-- Its policy, grants, keys, check and index go with it.
DROP TABLE "venue_features";
ALTER TABLE venues DROP CONSTRAINT venues_venue_type_valid;
ALTER TABLE venues DROP COLUMN venue_type;
