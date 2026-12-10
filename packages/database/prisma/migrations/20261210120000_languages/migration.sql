-- =============================================================================
-- A-216: English beside Croatian.
--
-- 1. users.locale: the language a member of staff chose for the interface, and
--    the one their e-mails are written in. Croatian until they choose.
-- 2. An order line keeps the name in every language the menu had when the
--    order was placed, beside the Croatian snapshot: a guest who ordered in
--    English follows the order in English, also after the menu changed. NULL
--    on orders placed before this migration (the Croatian snapshot is shown).
--
-- Forward only and additive: one column with a constant default, two nullable.
-- =============================================================================

ALTER TABLE "users" ADD COLUMN "locale" TEXT NOT NULL DEFAULT 'hr';
ALTER TABLE users ADD CONSTRAINT users_locale_supported CHECK (locale IN ('hr', 'en'));
-- Policy users_update: oneself only.
GRANT UPDATE (locale) ON users TO tableflow_app;

-- Both tables are append-only and granted table-wide (SELECT, INSERT).
ALTER TABLE "order_items" ADD COLUMN "product_name_i18n" JSONB;
ALTER TABLE order_items
  ADD CONSTRAINT order_items_product_name_i18n_valid
    CHECK (product_name_i18n IS NULL OR tf_is_valid_i18n(product_name_i18n, 120));

ALTER TABLE "order_item_modifiers" ADD COLUMN "name_i18n" JSONB;
ALTER TABLE order_item_modifiers
  ADD CONSTRAINT order_item_modifiers_name_i18n_valid
    CHECK (name_i18n IS NULL OR tf_is_valid_i18n(name_i18n, 120));
