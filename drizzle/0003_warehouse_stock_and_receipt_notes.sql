-- =============================================================================
-- POMOS Task 1 Forward Migration: Incoming Material -> Warehouse Stock Location
-- and Optional Receipt Notes
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Safe & Non-Destructive: Preserves all existing tables, constraints, and rows.
-- =============================================================================

BEGIN;

-- 1. Add optional notes column to material_receipts
ALTER TABLE "material_receipts"
  ADD COLUMN IF NOT EXISTS "notes" text;

-- 2. Add explicit stock_location column to stock_movements
ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "stock_location" text DEFAULT 'FINISHED_GOODS' NOT NULL;

-- Backfill any existing rows deterministically by stock_category
UPDATE "stock_movements"
SET "stock_location" = CASE
  WHEN "stock_category" = 'FINISHED_PRODUCT' THEN 'FINISHED_GOODS'
  ELSE 'WAREHOUSE'
END
WHERE "stock_location" IS NULL
   OR (
     "stock_category" IN ('PVC', 'PLASTIC_PART')
     AND "stock_location" = 'FINISHED_GOODS'
   );

CREATE INDEX IF NOT EXISTS "idx_stock_movements_stock_location"
  ON "stock_movements" USING btree ("stock_location");

CREATE INDEX IF NOT EXISTS "idx_stock_movements_cat_loc"
  ON "stock_movements" USING btree ("stock_category", "stock_location");

-- 3. Enforce valid stock_location values and location rules idempotently
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_stock_movements_location') THEN
    ALTER TABLE "stock_movements"
      ADD CONSTRAINT "chk_stock_movements_location" CHECK (
        "stock_location" IN ('WAREHOUSE', 'PRODUCTION_LINE', 'FINISHED_GOODS')
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_stock_movements_location_rules') THEN
    ALTER TABLE "stock_movements"
      ADD CONSTRAINT "chk_stock_movements_location_rules" CHECK (
        (
          ("stock_category" = 'FINISHED_PRODUCT' AND "stock_location" = 'FINISHED_GOODS')
          OR ("stock_category" IN ('PVC', 'PLASTIC_PART') AND "stock_location" IN ('WAREHOUSE', 'PRODUCTION_LINE'))
        )
        AND (
          "movement_type" NOT IN ('PVC_RECEIPT', 'PLASTIC_PART_RECEIPT')
          OR "stock_location" = 'WAREHOUSE'
        )
      );
  END IF;
END $$;

COMMIT;
