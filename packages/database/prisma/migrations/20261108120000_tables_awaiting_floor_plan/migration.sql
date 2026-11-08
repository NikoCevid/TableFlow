-- =============================================================================
-- A table made on the floor plan editor waits for the plan to be published
-- (A-186). It exists at once, with its QR code, but stays inactive (guests cannot
-- use its code) until a published plan places it. Publishing activates exactly
-- these tables, never one the venue switched off itself.
--
-- Additive: every existing table is not waiting.
-- =============================================================================

ALTER TABLE "tables" ADD COLUMN "awaiting_floor_plan" BOOLEAN NOT NULL DEFAULT false;

-- Waiting means not yet active.
ALTER TABLE "tables" ADD CONSTRAINT "tables_awaiting_floor_plan_check"
  CHECK (NOT awaiting_floor_plan OR NOT active);
