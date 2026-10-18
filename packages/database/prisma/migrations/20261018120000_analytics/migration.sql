-- =============================================================================
-- Phase 9: basic analytics.
--
--   1. Aggregate tables per venue and BUSINESS DAY: analytics_daily,
--      analytics_hourly, analytics_products. Tenant tables with RLS; the API
--      may only read them.
--   2. analytics_dirty_days: the days whose aggregates must be computed again.
--      A trigger on orders marks the day (insert, or a change of status). That
--      one small upsert is all the order path pays: no aggregate is computed
--      while an order is placed or moved.
--   3. worker_analytics_rollup_day(): the worker computes the marked days
--      again from the orders, one day per call (idempotent: the day's rows are
--      replaced). A mark is removed only if it did not move while the day was
--      being computed, so a change that commits meanwhile is never lost: the
--      day stays marked and is computed again. One day per transaction keeps
--      the order path from waiting on the worker.
--   4. Every day that already has orders is marked once (backfill).
--
-- Amounts are informative sums of order totals in minor units. They are not
-- receipts and not turnover for tax purposes (Lite has no fiscal data).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Aggregates
-- -----------------------------------------------------------------------------

CREATE TABLE "analytics_daily" (
    "venue_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "orders_placed" INTEGER NOT NULL,
    "orders_cancelled" INTEGER NOT NULL,
    "orders_delivered" INTEGER NOT NULL,
    "total_gross" BIGINT NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "analytics_daily_pkey" PRIMARY KEY ("venue_id", "business_date"),
    CONSTRAINT "analytics_daily_counts_check" CHECK (
      orders_placed >= 0 AND orders_cancelled >= 0 AND orders_delivered >= 0
      AND orders_cancelled + orders_delivered <= orders_placed),
    CONSTRAINT "analytics_daily_total_check" CHECK (total_gross >= 0),
    CONSTRAINT "analytics_daily_currency_check" CHECK (currency ~ '^[A-Z]{3}$')
);

CREATE TABLE "analytics_hourly" (
    "venue_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "hour" INTEGER NOT NULL,
    "orders" INTEGER NOT NULL,

    CONSTRAINT "analytics_hourly_pkey" PRIMARY KEY ("venue_id", "business_date", "hour"),
    CONSTRAINT "analytics_hourly_hour_check" CHECK (hour BETWEEN 0 AND 23),
    CONSTRAINT "analytics_hourly_orders_check" CHECK (orders > 0)
);

CREATE TABLE "analytics_products" (
    "venue_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "product_id" UUID NOT NULL,
    "product_name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "total_gross" BIGINT NOT NULL,

    CONSTRAINT "analytics_products_pkey" PRIMARY KEY ("venue_id", "business_date", "product_id"),
    CONSTRAINT "analytics_products_quantity_check" CHECK (quantity > 0),
    CONSTRAINT "analytics_products_total_check" CHECK (total_gross >= 0)
);

CREATE INDEX "analytics_products_venue_id_product_id_idx" ON "analytics_products"("venue_id", "product_id");

ALTER TABLE "analytics_daily" ADD CONSTRAINT "analytics_daily_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "analytics_hourly" ADD CONSTRAINT "analytics_hourly_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "analytics_products" ADD CONSTRAINT "analytics_products_venue_id_product_id_fkey"
  FOREIGN KEY ("venue_id", "product_id") REFERENCES "products"("venue_id", "id")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- -----------------------------------------------------------------------------
-- 2. Marked days
-- -----------------------------------------------------------------------------

CREATE TABLE "analytics_dirty_days" (
    "venue_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "marked_seq" BIGINT NOT NULL DEFAULT 1,
    "marked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analytics_dirty_days_pkey" PRIMARY KEY ("venue_id", "business_date")
);

CREATE INDEX "analytics_dirty_days_marked_at_idx" ON "analytics_dirty_days"("marked_at");

ALTER TABLE "analytics_dirty_days" ADD CONSTRAINT "analytics_dirty_days_venue_id_fkey"
  FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Row Level Security, as on every tenant table.
ALTER TABLE analytics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_hourly ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_dirty_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON analytics_daily FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON analytics_hourly FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON analytics_products FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY tenant_isolation ON analytics_dirty_days FOR ALL
  USING (venue_id = (SELECT app_venue_id())) WITH CHECK (venue_id = (SELECT app_venue_id()));

-- The API reads (the dirty days only to say "being updated"); nobody else writes.
REVOKE ALL ON analytics_daily, analytics_hourly, analytics_products, analytics_dirty_days FROM PUBLIC;
GRANT SELECT ON analytics_daily, analytics_hourly, analytics_products, analytics_dirty_days TO tableflow_app;

-- The mark. SECURITY DEFINER: the API role has no write privilege on the
-- table; the function writes exactly the day of the order being written.
CREATE FUNCTION tf_mark_analytics_day() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO analytics_dirty_days (venue_id, business_date, marked_seq, marked_at)
  VALUES (NEW.venue_id, NEW.business_date, 1, now())
  ON CONFLICT (venue_id, business_date)
  DO UPDATE SET marked_seq = analytics_dirty_days.marked_seq + 1;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION tf_mark_analytics_day() FROM PUBLIC;

CREATE TRIGGER orders_mark_analytics_day
  AFTER INSERT OR UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION tf_mark_analytics_day();

-- -----------------------------------------------------------------------------
-- 3. The rollup
-- -----------------------------------------------------------------------------

-- One day of one venue, computed again from its orders (internal, no grant).
CREATE FUNCTION tf_analytics_compute_day(p_venue_id uuid, p_business_date date)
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
                               orders_delivered, total_gross, computed_at)
  SELECT p_venue_id, p_business_date, COALESCE(max(o.currency), v_currency),
         count(*),
         count(*) FILTER (WHERE o.status = 'CANCELLED'),
         count(*) FILTER (WHERE o.status = 'DELIVERED'),
         COALESCE(sum(o.total_gross) FILTER (WHERE o.status <> 'CANCELLED'), 0),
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
     AND o.status <> 'CANCELLED'
   GROUP BY i.product_id;
END
$$;

REVOKE ALL ON FUNCTION tf_analytics_compute_day(uuid, date) FROM PUBLIC;

-- The worker's call: computes ONE marked day (the oldest mark) and answers
--   'computed' - a day was computed (call again),
--   'none'     - nothing is marked,
--   'busy'     - another rollup is running right now,
--   'failed'   - the day could not be computed; its mark was moved to the
--                back of the queue so the other days go on (the worker logs it).
-- One day per call, so per transaction: the order path upserts the same mark
-- row and must never wait for more than the commit of one day's computation.
-- The mark is removed only if it did not move meanwhile (marked_seq): a change
-- that commits during the computation keeps the day marked for the next call.
CREATE FUNCTION worker_analytics_rollup_day()
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  r record;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('tableflow.worker_analytics_rollup')) THEN
    RETURN 'busy';
  END IF;

  SELECT d.venue_id, d.business_date, d.marked_seq INTO r
    FROM analytics_dirty_days AS d
   ORDER BY d.marked_at, d.venue_id, d.business_date
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN 'none';
  END IF;

  BEGIN
    PERFORM tf_analytics_compute_day(r.venue_id, r.business_date);
  EXCEPTION WHEN OTHERS THEN
    -- The computation is rolled back (subtransaction); the day waits at the back.
    UPDATE analytics_dirty_days AS d SET marked_at = now()
     WHERE d.venue_id = r.venue_id AND d.business_date = r.business_date;
    RETURN 'failed';
  END;

  DELETE FROM analytics_dirty_days AS d
   WHERE d.venue_id = r.venue_id AND d.business_date = r.business_date
     AND d.marked_seq = r.marked_seq;
  RETURN 'computed';
END
$$;

REVOKE ALL ON FUNCTION worker_analytics_rollup_day() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_analytics_rollup_day() TO tableflow_worker;

-- -----------------------------------------------------------------------------
-- 4. Backfill: every day that already has orders.
-- -----------------------------------------------------------------------------

INSERT INTO analytics_dirty_days (venue_id, business_date)
SELECT DISTINCT venue_id, business_date FROM orders
ON CONFLICT DO NOTHING;
