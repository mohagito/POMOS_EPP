-- =============================================================================
-- POMOS Phase 1 Rollback Script: Revert Three-Stock Schema Extensions
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Preserves all original 47 stock_movements, 47 production_entries, 45 qr_codes,
-- 12 products, and 2 users.
-- =============================================================================

BEGIN;

-- 1. Remove any non-legacy stock_movements rows if any were created post-Phase 1
DELETE FROM "stock_movements"
WHERE "reference_transaction_id" IS NULL;

-- 2. Drop Phase 1 CHECK constraints and indexes on stock_movements
ALTER TABLE "stock_movements"
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_type_rules",
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_single_tx_ref",
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_category_target";

DROP INDEX IF EXISTS "uq_stock_movements_wrapping_category_type";
DROP INDEX IF EXISTS "idx_stock_movements_wrapping_id";
DROP INDEX IF EXISTS "idx_stock_movements_movement_type";
DROP INDEX IF EXISTS "idx_stock_movements_stock_category";
DROP INDEX IF EXISTS "idx_stock_movements_plastic_part_id";

-- 3. Drop Phase 1 columns from stock_movements and restore NOT NULL constraints
ALTER TABLE "stock_movements"
  DROP COLUMN IF EXISTS "reason",
  DROP COLUMN IF EXISTS "adjustment_id",
  DROP COLUMN IF EXISTS "wrapping_id",
  DROP COLUMN IF EXISTS "receipt_id",
  DROP COLUMN IF EXISTS "plastic_part_id",
  DROP COLUMN IF EXISTS "stock_category";

ALTER TABLE "stock_movements"
  ALTER COLUMN "product_id" SET NOT NULL,
  ALTER COLUMN "reference_transaction_id" SET NOT NULL;

-- 4. Drop Phase 1 tables in dependency order
DROP TABLE IF EXISTS "inventory_adjustments";
DROP TABLE IF EXISTS "wrapping_operations";
DROP TABLE IF EXISTS "material_receipts";
DROP TABLE IF EXISTS "plastic_parts";

COMMIT;
