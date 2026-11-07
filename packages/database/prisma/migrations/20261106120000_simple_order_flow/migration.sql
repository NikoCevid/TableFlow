-- =============================================================================
-- The simple order flow (A-181, A-182): staff accept or cancel an order, nothing
-- in between. The statuses, the state machine and its trigger stay as they are.
--
--   1. analytics_daily.orders_accepted: orders the venue accepted (CONFIRMED,
--      IN_PREPARATION, READY or DELIVERED). Those are the ones that count as
--      realised: value, average and top products no longer include an order
--      still waiting to be accepted (changes A-147). No order row is touched;
--      only the derived aggregates are computed again.
--   2. Two partial indexes for the board's list of orders that need attention
--      or were accepted a moment ago. An accepted order stays CONFIRMED for
--      good, so this list must not scan them.
--   3. Every day with orders is marked. The worker computes them again, one day
--      per transaction (A-146), reading the orders without locking them, while
--      the API reports those days as `pending`. Marking again changes nothing.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Accepted orders
-- -----------------------------------------------------------------------------

ALTER TABLE "analytics_daily" ADD COLUMN "orders_accepted" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "analytics_daily" ALTER COLUMN "orders_accepted" DROP DEFAULT;

ALTER TABLE "analytics_daily" DROP CONSTRAINT "analytics_daily_counts_check";
ALTER TABLE "analytics_daily" ADD CONSTRAINT "analytics_daily_counts_check" CHECK (
  orders_placed >= 0 AND orders_cancelled >= 0 AND orders_delivered >= 0 AND orders_accepted >= 0
  AND orders_cancelled + orders_delivered <= orders_placed
  AND orders_cancelled + orders_accepted <= orders_placed);

CREATE OR REPLACE FUNCTION tf_analytics_compute_day(p_venue_id uuid, p_business_date date)
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_timezone text;
  v_currency text;
BEGIN
  SELECT timezone, currency INTO v_timezone, v_currency FROM venues WHERE id = p_venue_id;

  DELETE FROM analytics_daily WHERE venue_id = p_venue_id AND business_date = p_business_date;
  DELETE FROM analytics_hourly WHERE venue_id = p_venue_id AND business_date = p_business_date;
  DELETE FROM analytics_products WHERE venue_id = p_venue_id AND business_date = p_business_date;

  INSERT INTO analytics_daily (venue_id, business_date, currency, orders_placed, orders_cancelled,
                               orders_delivered, orders_accepted, total_gross, computed_at)
  SELECT p_venue_id, p_business_date, COALESCE(max(o.currency), v_currency),
         count(*),
         count(*) FILTER (WHERE o.status = 'CANCELLED'),
         count(*) FILTER (WHERE o.status = 'DELIVERED'),
         count(*) FILTER (WHERE o.status IN ('CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED')),
         COALESCE(sum(o.total_gross)
           FILTER (WHERE o.status IN ('CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED')), 0),
         now()
    FROM orders AS o
   WHERE o.venue_id = p_venue_id AND o.business_date = p_business_date
  HAVING count(*) > 0;

  INSERT INTO analytics_hourly (venue_id, business_date, hour, orders)
  SELECT p_venue_id, p_business_date,
         extract(hour FROM o.created_at AT TIME ZONE v_timezone)::integer, count(*)
    FROM orders AS o
   WHERE o.venue_id = p_venue_id AND o.business_date = p_business_date
   GROUP BY 3;

  INSERT INTO analytics_products (venue_id, business_date, product_id, product_name, quantity, total_gross)
  SELECT p_venue_id, p_business_date, i.product_id,
         (array_agg(i.product_name_snapshot ORDER BY o.created_at DESC, o.id DESC))[1],
         sum(i.quantity), sum(i.line_total_gross)
    FROM order_items AS i
    JOIN orders AS o ON o.venue_id = i.venue_id AND o.id = i.order_id
   WHERE o.venue_id = p_venue_id AND o.business_date = p_business_date
     AND o.status IN ('CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED')
   GROUP BY i.product_id;
END
$$;

-- -----------------------------------------------------------------------------
-- 2. The board's list
-- -----------------------------------------------------------------------------

-- Orders nobody has dealt with yet (few, and they leave the index when seen).
CREATE INDEX "orders_board_unattended_idx" ON "orders"("venue_id", "id")
  WHERE (status = 'PENDING' OR acknowledged_at IS NULL) AND status NOT IN ('DELIVERED', 'CANCELLED');

-- Accepted orders by their last change: the board reads only the newest end.
CREATE INDEX "orders_board_accepted_idx" ON "orders"("venue_id", "updated_at")
  WHERE status IN ('CONFIRMED', 'IN_PREPARATION', 'READY');

-- -----------------------------------------------------------------------------
-- 3. Compute every day again
-- -----------------------------------------------------------------------------

INSERT INTO analytics_dirty_days (venue_id, business_date)
SELECT DISTINCT venue_id, business_date FROM orders
ON CONFLICT DO NOTHING;
