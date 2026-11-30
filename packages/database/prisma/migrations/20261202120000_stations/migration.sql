-- =============================================================================
-- A-205 phase 2c: stations (the bar and the kitchen).
--
-- 1. A category is prepared at a station (BAR by default); a product may
--    override it. The platform's catalogue suggests a station per category,
--    carried into a venue by an import.
-- 2. An order line keeps the station it was prepared at when the order was
--    made (`order_items` is append-only, so it never changes):
--    - a café order (no kitchen flow): every line BAR;
--    - a kitchen order without stations: every line KITCHEN;
--    - with stations: the product's station, else its category's.
--    A drinks-only order of a restaurant with stations is a café order.
-- Every existing row gets BAR: every existing order is a café order (2a's
-- rollout turned the kitchen flow off everywhere).
-- =============================================================================

CREATE TYPE "station" AS ENUM ('BAR', 'KITCHEN');

ALTER TABLE categories ADD COLUMN station "station" NOT NULL DEFAULT 'BAR';
-- NULL: the category's station.
ALTER TABLE products ADD COLUMN station "station";
ALTER TABLE catalog_categories ADD COLUMN station "station" NOT NULL DEFAULT 'BAR';
ALTER TABLE order_items ADD COLUMN station "station" NOT NULL DEFAULT 'BAR';

-- A café order has only BAR lines.
CREATE FUNCTION tf_order_items_station_valid() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.station = 'KITCHEN' AND NOT EXISTS (
    SELECT 1 FROM orders o
     WHERE o.id = NEW.order_id AND o.venue_id = NEW.venue_id AND o.kitchen_flow
  ) THEN
    RAISE EXCEPTION 'a line of an order without the kitchen flow is prepared at the bar'
      USING ERRCODE = '23514', TABLE = 'order_items', COLUMN = 'station';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tf_order_items_station_valid() FROM PUBLIC;

CREATE TRIGGER order_items_station_valid
  BEFORE INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION tf_order_items_station_valid();
