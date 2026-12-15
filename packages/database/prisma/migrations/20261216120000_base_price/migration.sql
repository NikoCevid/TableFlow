-- =============================================================================
-- A-225: the base price of a product, shown to guests beside its price with its
-- date ("Cijena na 10. 9. 2026.: 2,80 €").
--
-- A venue has one reference date; a product has its own base price and the date
-- it was valid on (a product introduced later keeps the day it was introduced).
-- Which date applies to a café, and whether a QR menu needs any of this, is
-- EXTERNAL VALIDATION REQUIRED: that is why the date is data, not a constant.
--
-- Forward only and additive: one venue column with a default, two nullable
-- product columns, CHECKs every row already there passes. Nothing is filled in
-- for existing products: their base price is entered by hand. The catalogue has
-- none (it belongs to the venue), and neither has an order.
-- =============================================================================

-- 1. The venue's reference date. Last column (column order follows the migrations).
ALTER TABLE "venues"
  ADD COLUMN "base_price_reference_date" DATE NOT NULL DEFAULT '2026-09-10';

-- Owner and platform change it through the application (menu.base_price).
GRANT UPDATE (base_price_reference_date) ON venues TO tableflow_app;

-- 2. The product's base price, gross, in minor units, and the day it was valid on.
-- products is granted table-wide to the runtime role and its RLS policy and its
-- menu version trigger cover every column, so the columns need nothing more.
ALTER TABLE "products"
  ADD COLUMN "base_price_gross" INTEGER,
  ADD COLUMN "base_price_date" DATE;

ALTER TABLE products
  ADD CONSTRAINT products_base_price_gross_range CHECK (base_price_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT products_base_price_complete
    CHECK ((base_price_gross IS NULL) = (base_price_date IS NULL));
