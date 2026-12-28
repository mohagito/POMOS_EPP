-- =============================================================================
-- POMOS Phase 1.1 Forward Migration: Convert material_receipts.delivery_date
-- from TEXT to PostgreSQL DATE
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Safe & Non-Destructive: material_receipts has 0 rows; preserves all existing
-- tables and records.
-- =============================================================================

BEGIN;

-- 1. Drop the existing metadata check constraint that referenced btrim(delivery_date)
ALTER TABLE "material_receipts"
  DROP CONSTRAINT IF EXISTS "chk_material_receipts_non_empty_meta";

-- 2. Alter delivery_date column from TEXT to PostgreSQL DATE
ALTER TABLE "material_receipts"
  ALTER COLUMN "delivery_date" TYPE date USING "delivery_date"::date;

-- 3. Re-add chk_material_receipts_non_empty_meta on the remaining text metadata columns
ALTER TABLE "material_receipts"
  ADD CONSTRAINT "chk_material_receipts_non_empty_meta" CHECK (
    length(btrim("idempotency_key")) > 0
    AND length(btrim("reference_code")) > 0
    AND length(btrim("created_by")) > 0
  );

COMMIT;
