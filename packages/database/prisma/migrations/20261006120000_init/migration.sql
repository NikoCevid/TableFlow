-- =============================================================================
-- TableFlow (Lite) - initial schema
--
-- PART 1  Structure that Prisma models (enums, tables, indexes, foreign keys).
--         Written by hand in the exact shape `prisma migrate dev` produces,
--         because the Prisma schema engine was not available in the authoring
--         environment. It is verified by the schema drift test and, in CI, by
--         `prisma migrate diff --exit-code`.
-- PART 2  Everything Prisma cannot model: CHECK constraints, functions,
--         triggers, Row Level Security, SECURITY DEFINER lookups and grants.
--
-- Prerequisite: the cluster roles `tableflow` (owner) and `tableflow_app`
-- (runtime) exist. They are infrastructure (infrastructure/postgres/init),
-- never created by migrations.
-- =============================================================================

-- =============================================================================
-- PART 1: Prisma-managed structure
-- =============================================================================

-- CreateEnum
CREATE TYPE "user_status" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "venue_status" AS ENUM ('ACTIVE', 'SUSPENDED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "acceptance_mode" AS ENUM ('AUTO', 'MANUAL');

-- CreateEnum
CREATE TYPE "member_role" AS ENUM ('OWNER', 'MANAGER', 'WAITER', 'KITCHEN');

-- CreateEnum
CREATE TYPE "member_status" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "qr_status" AS ENUM ('ACTIVE', 'ROTATED', 'REVOKED');

-- CreateEnum
CREATE TYPE "guest_session_status" AS ENUM ('ACTIVE', 'EXPIRED', 'REVOKED');

-- CreateEnum
CREATE TYPE "media_status" AS ENUM ('PENDING', 'READY', 'REJECTED');

-- CreateEnum
CREATE TYPE "order_status" AS ENUM ('PENDING', 'CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "actor_type" AS ENUM ('STAFF', 'GUEST', 'SYSTEM', 'PLATFORM');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "user_status" NOT NULL DEFAULT 'ACTIVE',
    "is_platform_admin" BOOLEAN NOT NULL DEFAULT false,
    "pseudonymized_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "venues" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "legal_name" TEXT,
    "oib" CHAR(11),
    "address" TEXT,
    "city" TEXT,
    "postal_code" TEXT,
    "country" CHAR(2) NOT NULL DEFAULT 'HR',
    "timezone" TEXT NOT NULL DEFAULT 'Europe/Zagreb',
    "currency" CHAR(3) NOT NULL DEFAULT 'EUR',
    "contact_email" TEXT,
    "contact_phone" TEXT,
    "status" "venue_status" NOT NULL DEFAULT 'ACTIVE',
    "acceptance_mode" "acceptance_mode" NOT NULL DEFAULT 'MANUAL',
    "business_day_cutoff_minutes" INTEGER NOT NULL DEFAULT 300,
    "guest_session_ttl_minutes" INTEGER NOT NULL DEFAULT 180,
    "unacknowledged_alert_seconds" INTEGER NOT NULL DEFAULT 60,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "venues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "venue_members" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "member_role" NOT NULL,
    "status" "member_status" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "venue_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "venue_invitations" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" "member_role" NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "invited_by_user_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "accepted_by_user_id" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "venue_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tables" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "name" TEXT,
    "capacity" INTEGER,
    "area" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "ordering_enabled" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "tables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "qr_codes" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "token_prefix" VARCHAR(8) NOT NULL,
    "status" "qr_status" NOT NULL DEFAULT 'ACTIVE',
    "image_storage_key" TEXT,
    "rotated_at" TIMESTAMPTZ(3),
    "grace_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "qr_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guest_sessions" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "qr_code_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "status" "guest_session_status" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip_hash" CHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guest_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "categories" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_assets" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "status" "media_status" NOT NULL DEFAULT 'PENDING',
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "media_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "description_i18n" JSONB,
    "image_id" UUID,
    "price_gross" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "modifier_groups" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "min_select" INTEGER NOT NULL DEFAULT 0,
    "max_select" INTEGER NOT NULL DEFAULT 1,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "modifier_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "modifiers" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "name_i18n" JSONB NOT NULL,
    "price_delta_gross" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "modifiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_modifier_groups" (
    "venue_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "modifier_group_id" UUID NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "product_modifier_groups_pkey" PRIMARY KEY ("product_id","modifier_group_id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "table_id" UUID NOT NULL,
    "guest_session_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "number" INTEGER NOT NULL,
    "status" "order_status" NOT NULL DEFAULT 'PENDING',
    "version" INTEGER NOT NULL DEFAULT 0,
    "currency" CHAR(3) NOT NULL,
    "total_gross" INTEGER NOT NULL,
    "guest_note" TEXT,
    "acknowledged_at" TIMESTAMPTZ(3),
    "acknowledged_by_user_id" UUID,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "product_name_snapshot" TEXT NOT NULL,
    "unit_price_gross" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "modifiers_total_gross" INTEGER NOT NULL DEFAULT 0,
    "line_total_gross" INTEGER NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_item_modifiers" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "modifier_id" UUID NOT NULL,
    "name_snapshot" TEXT NOT NULL,
    "group_name_snapshot" TEXT,
    "price_delta_gross" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_item_modifiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_status_history" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "from_status" "order_status",
    "to_status" "order_status" NOT NULL,
    "actor_type" "actor_type" NOT NULL,
    "actor_user_id" UUID,
    "actor_guest_session_id" UUID,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "resource_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "venue_event_counters" (
    "venue_id" UUID NOT NULL,
    "last_seq" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "venue_event_counters_pkey" PRIMARY KEY ("venue_id")
);

-- CreateTable
CREATE TABLE "order_number_counters" (
    "venue_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "last_number" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_number_counters_pkey" PRIMARY KEY ("venue_id","business_date")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "venue_id" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "type" TEXT NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "venue_id" UUID,
    "actor_type" "actor_type" NOT NULL,
    "actor_user_id" UUID,
    "actor_guest_session_id" UUID,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID,
    "before" JSONB,
    "after" JSONB,
    "ip_hash" CHAR(64),
    "user_agent" TEXT,
    "request_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email") WHERE (deleted_at IS NULL);

-- CreateIndex
CREATE INDEX "venue_members_user_id_idx" ON "venue_members"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "venue_members_venue_id_id_key" ON "venue_members"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "venue_members_venue_id_user_id_key" ON "venue_members"("venue_id", "user_id") WHERE (deleted_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "venue_invitations_token_hash_key" ON "venue_invitations"("token_hash");

-- CreateIndex
CREATE INDEX "venue_invitations_invited_by_user_id_idx" ON "venue_invitations"("invited_by_user_id");

-- CreateIndex
CREATE INDEX "venue_invitations_accepted_by_user_id_idx" ON "venue_invitations"("accepted_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "venue_invitations_venue_id_id_key" ON "venue_invitations"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "venue_invitations_venue_id_email_key" ON "venue_invitations"("venue_id", "email") WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));

-- CreateIndex
CREATE UNIQUE INDEX "tables_venue_id_id_key" ON "tables"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "tables_venue_id_number_key" ON "tables"("venue_id", "number") WHERE (deleted_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "qr_codes_token_hash_key" ON "qr_codes"("token_hash");

-- CreateIndex
CREATE INDEX "qr_codes_venue_id_table_id_idx" ON "qr_codes"("venue_id", "table_id");

-- CreateIndex
CREATE UNIQUE INDEX "qr_codes_venue_id_id_key" ON "qr_codes"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "qr_codes_table_id_key" ON "qr_codes"("table_id") WHERE (status = 'ACTIVE'::qr_status);

-- CreateIndex
CREATE UNIQUE INDEX "guest_sessions_token_hash_key" ON "guest_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "guest_sessions_expires_at_idx" ON "guest_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "guest_sessions_venue_id_table_id_idx" ON "guest_sessions"("venue_id", "table_id");

-- CreateIndex
CREATE INDEX "guest_sessions_venue_id_qr_code_id_idx" ON "guest_sessions"("venue_id", "qr_code_id");

-- CreateIndex
CREATE UNIQUE INDEX "guest_sessions_venue_id_id_key" ON "guest_sessions"("venue_id", "id");

-- CreateIndex
CREATE INDEX "categories_venue_id_sort_order_idx" ON "categories"("venue_id", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "categories_venue_id_id_key" ON "categories"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_key_key" ON "media_assets"("storage_key");

-- CreateIndex
CREATE INDEX "media_assets_created_by_user_id_idx" ON "media_assets"("created_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_venue_id_id_key" ON "media_assets"("venue_id", "id");

-- CreateIndex
CREATE INDEX "products_venue_id_active_idx" ON "products"("venue_id", "active");

-- CreateIndex
CREATE INDEX "products_venue_id_category_id_idx" ON "products"("venue_id", "category_id");

-- CreateIndex
CREATE INDEX "products_venue_id_image_id_idx" ON "products"("venue_id", "image_id");

-- CreateIndex
CREATE UNIQUE INDEX "products_venue_id_id_key" ON "products"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "modifier_groups_venue_id_id_key" ON "modifier_groups"("venue_id", "id");

-- CreateIndex
CREATE INDEX "modifiers_venue_id_group_id_idx" ON "modifiers"("venue_id", "group_id");

-- CreateIndex
CREATE UNIQUE INDEX "modifiers_venue_id_id_key" ON "modifiers"("venue_id", "id");

-- CreateIndex
CREATE INDEX "product_modifier_groups_venue_id_product_id_idx" ON "product_modifier_groups"("venue_id", "product_id");

-- CreateIndex
CREATE INDEX "product_modifier_groups_venue_id_modifier_group_id_idx" ON "product_modifier_groups"("venue_id", "modifier_group_id");

-- CreateIndex
CREATE INDEX "orders_venue_id_created_at_idx" ON "orders"("venue_id", "created_at");

-- CreateIndex
CREATE INDEX "orders_venue_id_status_idx" ON "orders"("venue_id", "status");

-- CreateIndex
CREATE INDEX "orders_table_id_status_idx" ON "orders"("table_id", "status");

-- CreateIndex
CREATE INDEX "orders_venue_id_guest_session_id_idx" ON "orders"("venue_id", "guest_session_id");

-- CreateIndex
CREATE INDEX "orders_acknowledged_by_user_id_idx" ON "orders"("acknowledged_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_venue_id_id_key" ON "orders"("venue_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_venue_id_business_date_number_key" ON "orders"("venue_id", "business_date", "number");

-- CreateIndex
CREATE INDEX "order_items_venue_id_order_id_idx" ON "order_items"("venue_id", "order_id");

-- CreateIndex
CREATE INDEX "order_items_venue_id_product_id_idx" ON "order_items"("venue_id", "product_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_items_venue_id_id_key" ON "order_items"("venue_id", "id");

-- CreateIndex
CREATE INDEX "order_item_modifiers_venue_id_order_item_id_idx" ON "order_item_modifiers"("venue_id", "order_item_id");

-- CreateIndex
CREATE INDEX "order_item_modifiers_venue_id_modifier_id_idx" ON "order_item_modifiers"("venue_id", "modifier_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_item_modifiers_order_item_id_modifier_id_key" ON "order_item_modifiers"("order_item_id", "modifier_id");

-- CreateIndex
CREATE INDEX "order_status_history_venue_id_order_id_created_at_idx" ON "order_status_history"("venue_id", "order_id", "created_at");

-- CreateIndex
CREATE INDEX "order_status_history_actor_user_id_idx" ON "order_status_history"("actor_user_id");

-- CreateIndex
CREATE INDEX "order_status_history_venue_id_actor_guest_session_id_idx" ON "order_status_history"("venue_id", "actor_guest_session_id");

-- CreateIndex
CREATE INDEX "idempotency_keys_venue_id_idx" ON "idempotency_keys"("venue_id");

-- CreateIndex
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_keys_scope_key_key" ON "idempotency_keys"("scope", "key");

-- CreateIndex
CREATE INDEX "outbox_events_created_at_idx" ON "outbox_events"("created_at") WHERE (published_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_venue_id_seq_key" ON "outbox_events"("venue_id", "seq");

-- CreateIndex
CREATE INDEX "audit_logs_venue_id_created_at_idx" ON "audit_logs"("venue_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_actor_user_id_idx" ON "audit_logs"("actor_user_id");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

-- AddForeignKey
ALTER TABLE "venue_members" ADD CONSTRAINT "venue_members_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "venue_members" ADD CONSTRAINT "venue_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "venue_invitations" ADD CONSTRAINT "venue_invitations_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "venue_invitations" ADD CONSTRAINT "venue_invitations_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "venue_invitations" ADD CONSTRAINT "venue_invitations_accepted_by_user_id_fkey" FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "tables" ADD CONSTRAINT "tables_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "qr_codes" ADD CONSTRAINT "qr_codes_venue_id_table_id_fkey" FOREIGN KEY ("venue_id", "table_id") REFERENCES "tables"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "guest_sessions" ADD CONSTRAINT "guest_sessions_venue_id_table_id_fkey" FOREIGN KEY ("venue_id", "table_id") REFERENCES "tables"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "guest_sessions" ADD CONSTRAINT "guest_sessions_venue_id_qr_code_id_fkey" FOREIGN KEY ("venue_id", "qr_code_id") REFERENCES "qr_codes"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "categories" ADD CONSTRAINT "categories_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_venue_id_category_id_fkey" FOREIGN KEY ("venue_id", "category_id") REFERENCES "categories"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_venue_id_image_id_fkey" FOREIGN KEY ("venue_id", "image_id") REFERENCES "media_assets"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modifier_groups" ADD CONSTRAINT "modifier_groups_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "modifiers" ADD CONSTRAINT "modifiers_venue_id_group_id_fkey" FOREIGN KEY ("venue_id", "group_id") REFERENCES "modifier_groups"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "product_modifier_groups" ADD CONSTRAINT "product_modifier_groups_venue_id_product_id_fkey" FOREIGN KEY ("venue_id", "product_id") REFERENCES "products"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "product_modifier_groups" ADD CONSTRAINT "product_modifier_groups_venue_id_modifier_group_id_fkey" FOREIGN KEY ("venue_id", "modifier_group_id") REFERENCES "modifier_groups"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_venue_id_table_id_fkey" FOREIGN KEY ("venue_id", "table_id") REFERENCES "tables"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_venue_id_guest_session_id_fkey" FOREIGN KEY ("venue_id", "guest_session_id") REFERENCES "guest_sessions"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_acknowledged_by_user_id_fkey" FOREIGN KEY ("acknowledged_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_venue_id_order_id_fkey" FOREIGN KEY ("venue_id", "order_id") REFERENCES "orders"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_venue_id_product_id_fkey" FOREIGN KEY ("venue_id", "product_id") REFERENCES "products"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_venue_id_order_item_id_fkey" FOREIGN KEY ("venue_id", "order_item_id") REFERENCES "order_items"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_item_modifiers" ADD CONSTRAINT "order_item_modifiers_venue_id_modifier_id_fkey" FOREIGN KEY ("venue_id", "modifier_id") REFERENCES "modifiers"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_venue_id_order_id_fkey" FOREIGN KEY ("venue_id", "order_id") REFERENCES "orders"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_venue_id_actor_guest_session_id_fkey" FOREIGN KEY ("venue_id", "actor_guest_session_id") REFERENCES "guest_sessions"("venue_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "venue_event_counters" ADD CONSTRAINT "venue_event_counters_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "order_number_counters" ADD CONSTRAINT "order_number_counters_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_venue_id_fkey" FOREIGN KEY ("venue_id") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- =============================================================================
-- PART 2: integrity and security that Prisma cannot model
-- =============================================================================
--
-- Custom SQLSTATE codes raised by the triggers below (class "TF"). The
-- application maps them to API error codes; they are exported as
-- DB_ERROR_CODES from @tableflow/database.
--
--   TF001  append-only table: UPDATE / DELETE / TRUNCATE refused
--   TF002  immutable column changed
--   TF003  order status transition not allowed by the state machine
--   TF004  order is in a terminal status and frozen
--   TF005  order must be created as a clean PENDING order (version 0)
--   TF006  guest session does not belong to the order's table and venue
--   TF007  cancel_reason is mandatory when cancelling an accepted order
--   TF008  order / line totals do not match their parts
--   40001  order version mismatch (compare-and-swap lost; standard code)
--   42501  platform administrator required (standard insufficient_privilege)

-- -----------------------------------------------------------------------------
-- 2.1 Helper functions
-- -----------------------------------------------------------------------------

-- Tenant context. The application sets `app.venue_id` / `app.user_id` with
-- set_config(..., true) at the start of EVERY transaction, from the
-- authenticated principal. Unset, empty or malformed => NULL => the RLS
-- predicates are never true => nothing is visible (fail closed).
CREATE FUNCTION app_venue_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN s.v ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN s.v::uuid
  END
  FROM (SELECT current_setting('app.venue_id', true) AS v) AS s
$$;

CREATE FUNCTION app_user_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN s.v ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN s.v::uuid
  END
  FROM (SELECT current_setting('app.user_id', true) AS v) AS s
$$;

-- Translated text stored in *_i18n columns: an object with a mandatory,
-- non-blank "hr" string, optional "en" / "de" / "it" strings, nothing else.
CREATE FUNCTION tf_is_valid_i18n(p_value jsonb, p_max_length integer) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN p_value IS NULL OR jsonb_typeof(p_value) <> 'object' THEN false
    WHEN jsonb_typeof(p_value -> 'hr') IS DISTINCT FROM 'string' THEN false
    ELSE NOT EXISTS (
      SELECT 1
      FROM jsonb_each(p_value) AS e(key, value)
      WHERE e.key NOT IN ('hr', 'en', 'de', 'it')
         OR jsonb_typeof(e.value) <> 'string'
         OR char_length(btrim(e.value #>> '{}')) = 0
         OR char_length(e.value #>> '{}') > p_max_length
    )
  END
$$;

-- The order state machine. Mirrors packages/shared/src/order-state.ts; the
-- database test suite compares the two for every (from, to) pair.
CREATE FUNCTION tf_order_transition_allowed(p_from order_status, p_to order_status) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE p_from
    WHEN 'PENDING'        THEN p_to IN ('CONFIRMED', 'CANCELLED')
    WHEN 'CONFIRMED'      THEN p_to IN ('IN_PREPARATION', 'CANCELLED')
    WHEN 'IN_PREPARATION' THEN p_to IN ('READY', 'CANCELLED')
    WHEN 'READY'          THEN p_to IN ('DELIVERED', 'CANCELLED')
    ELSE false
  END
$$;

-- -----------------------------------------------------------------------------
-- 2.2 CHECK constraints
-- -----------------------------------------------------------------------------

ALTER TABLE users
  ADD CONSTRAINT users_email_lowercase CHECK (email = lower(email)),
  ADD CONSTRAINT users_email_format CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND char_length(email) <= 254),
  ADD CONSTRAINT users_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 200);

ALTER TABLE venues
  ADD CONSTRAINT venues_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  ADD CONSTRAINT venues_legal_name_length CHECK (legal_name IS NULL OR char_length(btrim(legal_name)) BETWEEN 1 AND 200),
  ADD CONSTRAINT venues_oib_format CHECK (oib IS NULL OR oib ~ '^[0-9]{11}$'),
  ADD CONSTRAINT venues_country_format CHECK (country ~ '^[A-Z]{2}$'),
  ADD CONSTRAINT venues_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT venues_contact_email_lowercase CHECK (contact_email IS NULL OR contact_email = lower(contact_email)),
  ADD CONSTRAINT venues_business_day_cutoff_range CHECK (business_day_cutoff_minutes BETWEEN 0 AND 1439),
  ADD CONSTRAINT venues_guest_session_ttl_range CHECK (guest_session_ttl_minutes BETWEEN 15 AND 1440),
  ADD CONSTRAINT venues_unacknowledged_alert_range CHECK (unacknowledged_alert_seconds BETWEEN 10 AND 3600),
  ADD CONSTRAINT venues_version_non_negative CHECK (version >= 0);

ALTER TABLE venue_invitations
  ADD CONSTRAINT venue_invitations_email_lowercase CHECK (email = lower(email)),
  ADD CONSTRAINT venue_invitations_email_format CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND char_length(email) <= 254),
  ADD CONSTRAINT venue_invitations_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT venue_invitations_expiry_after_creation CHECK (expires_at > created_at),
  ADD CONSTRAINT venue_invitations_accepted_consistent CHECK ((accepted_at IS NULL) = (accepted_by_user_id IS NULL)),
  ADD CONSTRAINT venue_invitations_not_accepted_and_revoked CHECK (accepted_at IS NULL OR revoked_at IS NULL);

ALTER TABLE tables
  ADD CONSTRAINT tables_number_format CHECK (number = btrim(number) AND char_length(number) BETWEEN 1 AND 16),
  ADD CONSTRAINT tables_name_length CHECK (name IS NULL OR char_length(btrim(name)) BETWEEN 1 AND 80),
  ADD CONSTRAINT tables_area_length CHECK (area IS NULL OR char_length(btrim(area)) BETWEEN 1 AND 80),
  ADD CONSTRAINT tables_capacity_positive CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 1000),
  ADD CONSTRAINT tables_version_non_negative CHECK (version >= 0);

ALTER TABLE qr_codes
  ADD CONSTRAINT qr_codes_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT qr_codes_token_prefix_format CHECK (token_prefix ~ '^[A-Za-z0-9_-]{4,8}$'),
  ADD CONSTRAINT qr_codes_rotation_consistent CHECK (
    (status = 'ACTIVE' AND rotated_at IS NULL)
    OR (status = 'ROTATED' AND rotated_at IS NOT NULL)
    OR status = 'REVOKED'
  ),
  -- A grace period exists only for a ROTATED code and lasts at most 24 hours.
  ADD CONSTRAINT qr_codes_grace_window CHECK (
    grace_until IS NULL
    OR (status = 'ROTATED' AND grace_until > rotated_at AND grace_until <= rotated_at + interval '24 hours')
  );

ALTER TABLE guest_sessions
  ADD CONSTRAINT guest_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT guest_sessions_ip_hash_format CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT guest_sessions_expiry_after_creation CHECK (expires_at > created_at);

ALTER TABLE categories
  ADD CONSTRAINT categories_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  ADD CONSTRAINT categories_version_non_negative CHECK (version >= 0);

ALTER TABLE media_assets
  -- jpeg / png / webp only. SVG is never accepted (script execution risk).
  ADD CONSTRAINT media_assets_content_type_allowed CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  ADD CONSTRAINT media_assets_size_range CHECK (size_bytes BETWEEN 1 AND 20971520),
  ADD CONSTRAINT media_assets_dimensions_range CHECK (
    (width IS NULL OR width BETWEEN 1 AND 20000) AND (height IS NULL OR height BETWEEN 1 AND 20000)
  ),
  ADD CONSTRAINT media_assets_storage_key_length CHECK (char_length(storage_key) BETWEEN 1 AND 512);

ALTER TABLE products
  ADD CONSTRAINT products_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  ADD CONSTRAINT products_description_i18n_valid CHECK (description_i18n IS NULL OR tf_is_valid_i18n(description_i18n, 2000)),
  ADD CONSTRAINT products_price_gross_range CHECK (price_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT products_version_non_negative CHECK (version >= 0);

ALTER TABLE modifier_groups
  ADD CONSTRAINT modifier_groups_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  ADD CONSTRAINT modifier_groups_selection_range CHECK (
    min_select >= 0 AND max_select >= 1 AND max_select >= min_select AND max_select <= 50
  ),
  ADD CONSTRAINT modifier_groups_version_non_negative CHECK (version >= 0);

ALTER TABLE modifiers
  ADD CONSTRAINT modifiers_name_i18n_valid CHECK (tf_is_valid_i18n(name_i18n, 120)),
  -- Never negative in Lite (no discounts through modifiers).
  ADD CONSTRAINT modifiers_price_delta_gross_range CHECK (price_delta_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT modifiers_version_non_negative CHECK (version >= 0);

ALTER TABLE orders
  ADD CONSTRAINT orders_number_positive CHECK (number > 0),
  ADD CONSTRAINT orders_version_non_negative CHECK (version >= 0),
  ADD CONSTRAINT orders_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT orders_total_gross_range CHECK (total_gross BETWEEN 0 AND 2000000000),
  ADD CONSTRAINT orders_guest_note_length CHECK (guest_note IS NULL OR char_length(guest_note) BETWEEN 1 AND 280),
  ADD CONSTRAINT orders_cancel_reason_only_when_cancelled CHECK (
    cancel_reason IS NULL
    OR (status = 'CANCELLED' AND char_length(btrim(cancel_reason)) BETWEEN 1 AND 500)
  ),
  ADD CONSTRAINT orders_acknowledged_consistent CHECK (acknowledged_by_user_id IS NULL OR acknowledged_at IS NOT NULL);

ALTER TABLE order_items
  ADD CONSTRAINT order_items_quantity_range CHECK (quantity BETWEEN 1 AND 99),
  ADD CONSTRAINT order_items_unit_price_gross_range CHECK (unit_price_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT order_items_modifiers_total_gross_range CHECK (modifiers_total_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT order_items_line_total_gross_range CHECK (line_total_gross BETWEEN 0 AND 2000000000),
  -- bigint arithmetic: an overflowing product is a clean CHECK violation, not an integer overflow error.
  ADD CONSTRAINT order_items_line_total_matches CHECK (
    line_total_gross::bigint = (unit_price_gross::bigint + modifiers_total_gross::bigint) * quantity::bigint
  ),
  ADD CONSTRAINT order_items_product_name_snapshot_length CHECK (char_length(btrim(product_name_snapshot)) BETWEEN 1 AND 300),
  ADD CONSTRAINT order_items_position_non_negative CHECK (position >= 0);

ALTER TABLE order_item_modifiers
  ADD CONSTRAINT order_item_modifiers_price_delta_gross_range CHECK (price_delta_gross BETWEEN 0 AND 100000000),
  ADD CONSTRAINT order_item_modifiers_name_snapshot_length CHECK (char_length(btrim(name_snapshot)) BETWEEN 1 AND 300);

ALTER TABLE order_status_history
  -- from_status is NULL exactly for the creation row.
  ADD CONSTRAINT order_status_history_creation_row CHECK ((from_status IS NULL) = (to_status = 'PENDING')),
  ADD CONSTRAINT order_status_history_transition_allowed CHECK (
    from_status IS NULL OR tf_order_transition_allowed(from_status, to_status)
  ),
  ADD CONSTRAINT order_status_history_actor_consistent CHECK (
    (actor_type IN ('STAFF', 'PLATFORM') AND actor_user_id IS NOT NULL AND actor_guest_session_id IS NULL)
    OR (actor_type = 'GUEST' AND actor_guest_session_id IS NOT NULL AND actor_user_id IS NULL)
    OR (actor_type = 'SYSTEM' AND actor_user_id IS NULL AND actor_guest_session_id IS NULL)
  ),
  ADD CONSTRAINT order_status_history_reason_length CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 500);

ALTER TABLE idempotency_keys
  ADD CONSTRAINT idempotency_keys_scope_length CHECK (char_length(scope) BETWEEN 1 AND 200),
  ADD CONSTRAINT idempotency_keys_key_format CHECK (key ~ '^[A-Za-z0-9_-]{8,128}$'),
  ADD CONSTRAINT idempotency_keys_request_hash_format CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT idempotency_keys_response_status_range CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  ADD CONSTRAINT idempotency_keys_expiry_after_creation CHECK (expires_at > created_at);

ALTER TABLE venue_event_counters
  ADD CONSTRAINT venue_event_counters_last_seq_non_negative CHECK (last_seq >= 0);

ALTER TABLE order_number_counters
  ADD CONSTRAINT order_number_counters_last_number_non_negative CHECK (last_number >= 0);

ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_seq_positive CHECK (seq > 0),
  ADD CONSTRAINT outbox_events_type_format CHECK (type ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$' AND char_length(type) <= 100),
  ADD CONSTRAINT outbox_events_aggregate_type_format CHECK (aggregate_type ~ '^[a-z][a-z_]{0,49}$'),
  ADD CONSTRAINT outbox_events_payload_object CHECK (jsonb_typeof(payload) = 'object');

ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_action_format CHECK (action ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$' AND char_length(action) <= 100),
  ADD CONSTRAINT audit_logs_entity_type_format CHECK (entity_type ~ '^[a-z][a-z_]{0,49}$'),
  ADD CONSTRAINT audit_logs_ip_hash_format CHECK (ip_hash IS NULL OR ip_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT audit_logs_user_agent_length CHECK (user_agent IS NULL OR char_length(user_agent) <= 512),
  ADD CONSTRAINT audit_logs_request_id_length CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 128);

-- -----------------------------------------------------------------------------
-- 2.3 Counters: gap-free, serialised by a row lock, a rollback consumes nothing.
--     Never max()+1 (races), never a SEQUENCE (gaps on rollback).
--
-- Every function that reads or writes a table pins its search_path with
-- pg_temp LAST. Otherwise a session could create a temporary table with the
-- same name (temporary schemas are searched first by default) and feed the
-- function fabricated rows.
-- -----------------------------------------------------------------------------

CREATE FUNCTION next_venue_event_seq(p_venue_id uuid) RETURNS bigint
LANGUAGE sql VOLATILE
SET search_path = public, pg_temp
AS $$
  INSERT INTO venue_event_counters AS c (venue_id, last_seq)
  VALUES (p_venue_id, 1)
  ON CONFLICT (venue_id) DO UPDATE SET last_seq = c.last_seq + 1
  RETURNING c.last_seq
$$;

CREATE FUNCTION next_order_number(p_venue_id uuid, p_business_date date) RETURNS integer
LANGUAGE sql VOLATILE
SET search_path = public, pg_temp
AS $$
  INSERT INTO order_number_counters AS c (venue_id, business_date, last_number)
  VALUES (p_venue_id, p_business_date, 1)
  ON CONFLICT (venue_id, business_date) DO UPDATE SET last_number = c.last_number + 1
  RETURNING c.last_number
$$;

-- -----------------------------------------------------------------------------
-- 2.4 Generic triggers
-- -----------------------------------------------------------------------------

CREATE FUNCTION tf_set_updated_at() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- A row never moves to another tenant, not even when the owner role tries.
CREATE FUNCTION tf_prevent_venue_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.venue_id IS DISTINCT FROM OLD.venue_id THEN
    RAISE EXCEPTION 'venue_id of %.% is immutable', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = 'TF002', TABLE = TG_TABLE_NAME, COLUMN = 'venue_id';
  END IF;
  RETURN NEW;
END
$$;

CREATE FUNCTION tf_prevent_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'TF001', TABLE = TG_TABLE_NAME;
END
$$;

CREATE FUNCTION tf_validate_venue_timezone() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names AS z WHERE z.name = NEW.timezone) THEN
    RAISE EXCEPTION 'unknown time zone'
      USING ERRCODE = '22023', TABLE = TG_TABLE_NAME, COLUMN = 'timezone';
  END IF;
  RETURN NEW;
END
$$;

DO $$
DECLARE
  t text;
BEGIN
  -- updated_at is maintained by the database, whatever the client sends.
  FOREACH t IN ARRAY ARRAY[
    'users', 'venues', 'venue_members', 'tables', 'qr_codes', 'categories', 'media_assets',
    'products', 'modifier_groups', 'modifiers', 'venue_event_counters', 'order_number_counters'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION tf_set_updated_at()',
      t || '_set_updated_at', t);
  END LOOP;

  -- venue_id is immutable on every tenant table.
  FOREACH t IN ARRAY ARRAY[
    'venue_members', 'venue_invitations', 'tables', 'qr_codes', 'guest_sessions', 'categories',
    'media_assets', 'products', 'modifier_groups', 'modifiers', 'product_modifier_groups',
    'idempotency_keys', 'venue_event_counters', 'order_number_counters', 'outbox_events'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OF venue_id ON %I FOR EACH ROW EXECUTE FUNCTION tf_prevent_venue_change()',
      t || '_venue_immutable', t);
  END LOOP;

  -- Append-only tables: no UPDATE, no DELETE, no TRUNCATE, for anyone.
  FOREACH t IN ARRAY ARRAY['audit_logs', 'order_items', 'order_item_modifiers', 'order_status_history'] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION tf_prevent_mutation()',
      t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION tf_prevent_mutation()',
      t || '_no_truncate', t);
  END LOOP;
END
$$;

CREATE TRIGGER venues_validate_timezone
  BEFORE INSERT OR UPDATE OF timezone ON venues
  FOR EACH ROW EXECUTE FUNCTION tf_validate_venue_timezone();

-- -----------------------------------------------------------------------------
-- 2.5 Orders: creation rules, state machine, compare-and-swap
-- -----------------------------------------------------------------------------

CREATE FUNCTION tf_orders_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session_table_id uuid;
  v_venue_currency text;
BEGIN
  IF NEW.status <> 'PENDING' OR NEW.version <> 0 THEN
    RAISE EXCEPTION 'an order must be created as PENDING with version 0'
      USING ERRCODE = 'TF005', TABLE = 'orders';
  END IF;
  IF NEW.acknowledged_at IS NOT NULL OR NEW.acknowledged_by_user_id IS NOT NULL OR NEW.cancel_reason IS NOT NULL THEN
    RAISE EXCEPTION 'a new order cannot be acknowledged or cancelled'
      USING ERRCODE = 'TF005', TABLE = 'orders';
  END IF;

  -- The guest session must belong to the same table and venue. The composite
  -- foreign key only proves the venue; this proves the table as well.
  SELECT s.table_id INTO v_session_table_id
  FROM guest_sessions AS s
  WHERE s.id = NEW.guest_session_id AND s.venue_id = NEW.venue_id;

  IF NOT FOUND OR v_session_table_id <> NEW.table_id THEN
    RAISE EXCEPTION 'guest session does not belong to this table and venue'
      USING ERRCODE = 'TF006', TABLE = 'orders';
  END IF;

  -- The order snapshots the venue currency; it cannot invent another one.
  SELECT v.currency INTO v_venue_currency FROM venues AS v WHERE v.id = NEW.venue_id;
  IF NOT FOUND OR v_venue_currency <> NEW.currency THEN
    RAISE EXCEPTION 'order currency must equal the venue currency'
      USING ERRCODE = 'TF005', TABLE = 'orders', COLUMN = 'currency';
  END IF;

  RETURN NEW;
END
$$;

CREATE TRIGGER orders_before_insert
  BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION tf_orders_before_insert();

CREATE FUNCTION tf_orders_before_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- 1. Identity, pricing and placement never change after creation.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
     OR NEW.table_id IS DISTINCT FROM OLD.table_id
     OR NEW.guest_session_id IS DISTINCT FROM OLD.guest_session_id
     OR NEW.business_date IS DISTINCT FROM OLD.business_date
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.total_gross IS DISTINCT FROM OLD.total_gross
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.guest_note IS DISTINCT FROM OLD.guest_note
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

CREATE TRIGGER orders_before_update
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION tf_orders_before_update();

-- Totals are checked at COMMIT (deferred), once the whole order graph exists:
--   orders.total_gross                = sum(order_items.line_total_gross), at least one item
--   order_items.modifiers_total_gross = sum(order_item_modifiers.price_delta_gross)
-- Combined with append-only items this means a committed order can never
-- disagree with its lines.
CREATE FUNCTION tf_check_order_totals() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order_id uuid;
  v_total bigint;
  v_sum bigint;
  v_count bigint;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    v_order_id := NEW.id;
  ELSE
    v_order_id := NEW.order_id;
  END IF;

  SELECT o.total_gross INTO v_total FROM orders AS o WHERE o.id = v_order_id;
  SELECT COALESCE(sum(i.line_total_gross), 0), count(*) INTO v_sum, v_count
  FROM order_items AS i WHERE i.order_id = v_order_id;

  IF v_total IS NULL OR v_count = 0 OR v_sum <> v_total THEN
    RAISE EXCEPTION 'order total does not match its items'
      USING ERRCODE = 'TF008', TABLE = 'orders', COLUMN = 'total_gross';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER orders_total_matches_items
  AFTER INSERT ON orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tf_check_order_totals();

CREATE CONSTRAINT TRIGGER order_items_total_matches_order
  AFTER INSERT ON order_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tf_check_order_totals();

CREATE FUNCTION tf_check_item_modifier_totals() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_item_id uuid;
  v_expected bigint;
  v_sum bigint;
BEGIN
  IF TG_TABLE_NAME = 'order_items' THEN
    v_item_id := NEW.id;
  ELSE
    v_item_id := NEW.order_item_id;
  END IF;

  SELECT i.modifiers_total_gross INTO v_expected FROM order_items AS i WHERE i.id = v_item_id;
  SELECT COALESCE(sum(m.price_delta_gross), 0) INTO v_sum
  FROM order_item_modifiers AS m WHERE m.order_item_id = v_item_id;

  IF v_expected IS NULL OR v_sum <> v_expected THEN
    RAISE EXCEPTION 'order item modifiers total does not match its modifiers'
      USING ERRCODE = 'TF008', TABLE = 'order_items', COLUMN = 'modifiers_total_gross';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER order_items_modifiers_total_matches
  AFTER INSERT ON order_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tf_check_item_modifier_totals();

CREATE CONSTRAINT TRIGGER order_item_modifiers_total_matches_item
  AFTER INSERT ON order_item_modifiers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION tf_check_item_modifier_totals();

-- -----------------------------------------------------------------------------
-- 2.6 Row Level Security
--
-- The owner role (`tableflow`) owns the tables and is therefore exempt: it
-- runs migrations, seed and tests. The runtime role (`tableflow_app`) is not
-- the owner, is NOSUPERUSER and NOBYPASSRLS, so every statement it runs is
-- filtered. Policies are not restricted to a role: any future non-owner role
-- gets the same tenant filter instead of unrestricted access.
--
-- `(SELECT app_venue_id())` is evaluated once per statement (InitPlan).
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  -- Plain tenant tables: a row is visible and writable only inside its venue.
  FOREACH t IN ARRAY ARRAY[
    'venue_invitations', 'tables', 'qr_codes', 'guest_sessions', 'categories', 'media_assets',
    'products', 'modifier_groups', 'modifiers', 'product_modifier_groups', 'orders', 'order_items',
    'order_item_modifiers', 'order_status_history', 'idempotency_keys', 'venue_event_counters',
    'order_number_counters', 'outbox_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL '
      'USING (venue_id = (SELECT app_venue_id())) '
      'WITH CHECK (venue_id = (SELECT app_venue_id()))', t);
  END LOOP;
END
$$;

-- venue_members: visible inside the current venue, plus the user's own
-- memberships anywhere (needed to list "my venues" and to resolve a principal).
-- Writable only inside the current venue.
ALTER TABLE venue_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY venue_members_select ON venue_members FOR SELECT
  USING (venue_id = (SELECT app_venue_id()) OR user_id = (SELECT app_user_id()));
CREATE POLICY venue_members_insert ON venue_members FOR INSERT
  WITH CHECK (venue_id = (SELECT app_venue_id()));
CREATE POLICY venue_members_update ON venue_members FOR UPDATE
  USING (venue_id = (SELECT app_venue_id()))
  WITH CHECK (venue_id = (SELECT app_venue_id()));

-- venues: the current venue, plus venues where the user is an active member.
-- Only the current venue can be updated. There is NO insert or delete policy:
-- venues are created through platform_create_venue() and never deleted.
ALTER TABLE venues ENABLE ROW LEVEL SECURITY;
CREATE POLICY venues_select ON venues FOR SELECT
  USING (
    id = (SELECT app_venue_id())
    OR EXISTS (
      SELECT 1 FROM venue_members AS m
      WHERE m.venue_id = venues.id
        AND m.user_id = (SELECT app_user_id())
        AND m.status = 'ACTIVE'
        AND m.deleted_at IS NULL
    )
  );
CREATE POLICY venues_update ON venues FOR UPDATE
  USING (id = (SELECT app_venue_id()))
  WITH CHECK (id = (SELECT app_venue_id()));

-- users: yourself, and colleagues of the current venue. Update yourself only.
-- Users are created through a SECURITY DEFINER function (auth migration).
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_select ON users FOR SELECT
  USING (
    id = (SELECT app_user_id())
    OR EXISTS (
      SELECT 1 FROM venue_members AS m
      WHERE m.user_id = users.id AND m.venue_id = (SELECT app_venue_id())
    )
  );
CREATE POLICY users_update ON users FOR UPDATE
  USING (id = (SELECT app_user_id()))
  WITH CHECK (id = (SELECT app_user_id()));

-- audit_logs: readable per venue. Insertable for the current venue or with no
-- venue at all (authentication and platform events); venue-less rows are not
-- readable by the runtime role.
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_logs_select ON audit_logs FOR SELECT
  USING (venue_id = (SELECT app_venue_id()));
CREATE POLICY audit_logs_insert ON audit_logs FOR INSERT
  WITH CHECK (venue_id IS NULL OR venue_id = (SELECT app_venue_id()));

-- -----------------------------------------------------------------------------
-- 2.7 SECURITY DEFINER lookups
--
-- The ONLY queries that run without a tenant context. Each takes an
-- unguessable secret hash (or checks the caller is a platform administrator)
-- and returns the minimum needed to establish a context. They never expose a
-- table. search_path is pinned; EXECUTE is revoked from PUBLIC in 2.8.
-- -----------------------------------------------------------------------------

-- Resolves a scanned QR token (SHA-256 hex of the token). Returns the row for
-- any status so the application can decide and log; zero rows = unknown token.
CREATE FUNCTION resolve_qr_token(p_token_hash text)
RETURNS TABLE (
  qr_code_id uuid,
  venue_id uuid,
  table_id uuid,
  qr_status qr_status,
  grace_until timestamptz,
  table_active boolean,
  table_ordering_enabled boolean,
  table_deleted boolean,
  venue_status venue_status,
  guest_session_ttl_minutes integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT q.id, q.venue_id, q.table_id, q.status, q.grace_until,
         t.active, t.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status, v.guest_session_ttl_minutes
  FROM qr_codes AS q
  JOIN tables AS t ON t.venue_id = q.venue_id AND t.id = q.table_id
  JOIN venues AS v ON v.id = q.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND q.token_hash = p_token_hash::bpchar
$$;

-- Resolves a guest session cookie (SHA-256 hex of the cookie value).
CREATE FUNCTION resolve_guest_session(p_token_hash text)
RETURNS TABLE (
  guest_session_id uuid,
  venue_id uuid,
  table_id uuid,
  session_status guest_session_status,
  expires_at timestamptz,
  last_seen_at timestamptz,
  table_active boolean,
  table_ordering_enabled boolean,
  table_deleted boolean,
  venue_status venue_status
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, s.venue_id, s.table_id, s.status, s.expires_at, s.last_seen_at,
         t.active, t.ordering_enabled, t.deleted_at IS NOT NULL,
         v.status
  FROM guest_sessions AS s
  JOIN tables AS t ON t.venue_id = s.venue_id AND t.id = s.table_id
  JOIN venues AS v ON v.id = s.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND s.token_hash = p_token_hash::bpchar
$$;

-- Resolves an invitation token (SHA-256 hex of the token).
CREATE FUNCTION resolve_invitation(p_token_hash text)
RETURNS TABLE (
  invitation_id uuid,
  venue_id uuid,
  venue_name text,
  venue_status venue_status,
  email text,
  role member_role,
  expires_at timestamptz,
  accepted_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id, i.venue_id, v.name, v.status, i.email, i.role,
         i.expires_at, i.accepted_at, i.revoked_at
  FROM venue_invitations AS i
  JOIN venues AS v ON v.id = i.venue_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$'
    AND i.token_hash = p_token_hash::bpchar
$$;

-- True when the current context user is an active platform administrator.
-- SECURITY DEFINER because that user may not be visible through RLS.
CREATE FUNCTION tf_is_platform_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM users AS u
    WHERE u.id = app_user_id()
      AND u.is_platform_admin
      AND u.status = 'ACTIVE'
      AND u.deleted_at IS NULL
  )
$$;

-- Creates a venue. There is no INSERT policy on venues, so this is the only
-- way the runtime role can create one, and only for a platform administrator.
CREATE FUNCTION platform_create_venue(
  p_id uuid,
  p_name text,
  p_legal_name text DEFAULT NULL,
  p_oib text DEFAULT NULL,
  p_address text DEFAULT NULL,
  p_city text DEFAULT NULL,
  p_postal_code text DEFAULT NULL,
  p_contact_email text DEFAULT NULL,
  p_contact_phone text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;

  INSERT INTO venues (id, name, legal_name, oib, address, city, postal_code, contact_email, contact_phone)
  VALUES (p_id, p_name, p_legal_name, p_oib, p_address, p_city, p_postal_code, p_contact_email, p_contact_phone);

  RETURN p_id;
END
$$;

-- Lists venues for the platform console. Deliberately no menu, order or member data.
CREATE FUNCTION platform_list_venues(p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
RETURNS TABLE (
  id uuid,
  name text,
  legal_name text,
  city text,
  status venue_status,
  created_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT tf_is_platform_admin() THEN
    RAISE EXCEPTION 'platform administrator required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT v.id, v.name, v.legal_name, v.city, v.status, v.created_at
  FROM venues AS v
  ORDER BY v.created_at DESC, v.id DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0);
END
$$;

-- -----------------------------------------------------------------------------
-- 2.8 Privileges of the runtime role (least privilege)
-- -----------------------------------------------------------------------------

-- Nothing is reachable unless granted below.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM tableflow_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO tableflow_app;

-- users: read, and edit only your display name. Email, status, the platform
-- flag and pseudonymisation go through dedicated functions.
GRANT SELECT ON users TO tableflow_app;
GRANT UPDATE (name, updated_at) ON users TO tableflow_app;

-- venues: no INSERT, no DELETE. Status, country and currency are not editable
-- by the application (platform operations).
GRANT SELECT ON venues TO tableflow_app;
GRANT UPDATE (
  name, legal_name, oib, address, city, postal_code, timezone, contact_email, contact_phone,
  acceptance_mode, business_day_cutoff_minutes, guest_session_ttl_minutes,
  unacknowledged_alert_seconds, version, updated_at
) ON venues TO tableflow_app;

-- Soft-deleted or revocable data: never DELETE.
GRANT SELECT, INSERT, UPDATE ON
  venue_members, venue_invitations, tables, qr_codes, categories, media_assets, products,
  modifier_groups, modifiers, product_modifier_groups, orders,
  venue_event_counters, order_number_counters
TO tableflow_app;

-- Append-only data: read and insert only.
GRANT SELECT, INSERT ON
  order_items, order_item_modifiers, order_status_history, audit_logs
TO tableflow_app;

-- Operational data with a retention job: the only tables with DELETE.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  guest_sessions, idempotency_keys, outbox_events
TO tableflow_app;

-- SECURITY DEFINER functions: callable by the runtime role only.
REVOKE ALL ON FUNCTION resolve_qr_token(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_guest_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_invitation(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION tf_is_platform_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION platform_create_venue(uuid, text, text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION platform_list_venues(integer, integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION resolve_qr_token(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION resolve_guest_session(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION resolve_invitation(text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION platform_create_venue(uuid, text, text, text, text, text, text, text, text) TO tableflow_app;
GRANT EXECUTE ON FUNCTION platform_list_venues(integer, integer) TO tableflow_app;
