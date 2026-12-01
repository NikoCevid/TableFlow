-- =============================================================================
-- A-205 phase 2e: a paired kitchen tablet is an actor of its own.
--
-- Additive, and alone in this migration: a value added to an enum cannot be
-- used in the transaction that adds it (the next migration uses it).
-- =============================================================================

ALTER TYPE "actor_type" ADD VALUE 'DEVICE';
