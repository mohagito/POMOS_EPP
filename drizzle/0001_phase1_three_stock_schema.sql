-- =============================================================================
-- POMOS Phase 1 Forward Migration: Three-Stock Management Schema & Seeding
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Safe & Non-Destructive: Preserves all existing records (users, products,
-- qr_codes, production_entries, stock_movements) and stock balances.
-- =============================================================================

BEGIN;

-- 1. Create plastic_parts table (4 canonical Plastic Part variants)
CREATE TABLE IF NOT EXISTS "plastic_parts" (
  "id" serial PRIMARY KEY NOT NULL,
  "code" text NOT NULL,
  "name" text NOT NULL,
  "drive_config" text NOT NULL,
  "side" text NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "plastic_parts_code_unique" UNIQUE("code"),
  CONSTRAINT "chk_plastic_parts_code" CHECK ("code" IN ('PLASTIC-DRIVER-LHD', 'PLASTIC-DRIVER-RHD', 'PLASTIC-PASSENGER-LHD', 'PLASTIC-PASSENGER-RHD')),
  CONSTRAINT "chk_plastic_parts_drive_config" CHECK ("drive_config" IN ('LHD', 'RHD')),
  CONSTRAINT "chk_plastic_parts_side" CHECK ("side" IN ('DRIVER', 'PASSENGER'))
);

CREATE INDEX IF NOT EXISTS "idx_plastic_parts_code" ON "plastic_parts" USING btree ("code");

-- 2. Create material_receipts table (Incoming PVC and Plastic Part deliveries)
CREATE TABLE IF NOT EXISTS "material_receipts" (
  "id" serial PRIMARY KEY NOT NULL,
  "idempotency_key" text NOT NULL,
  "material_category" text NOT NULL,
  "product_id" integer REFERENCES "products"("id"),
  "plastic_part_id" integer REFERENCES "plastic_parts"("id"),
  "reference_code" text NOT NULL,
  "quantity" integer NOT NULL,
  "delivery_date" text NOT NULL,
  "supplier" text,
  "created_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "material_receipts_idempotency_key_unique" UNIQUE("idempotency_key"),
  CONSTRAINT "chk_material_receipts_category_ref" CHECK (
    (("material_category" = 'PVC' AND "product_id" IS NOT NULL AND "plastic_part_id" IS NULL)
     OR ("material_category" = 'PLASTIC_PART' AND "product_id" IS NULL AND "plastic_part_id" IS NOT NULL))
  ),
  CONSTRAINT "chk_material_receipts_positive_qty" CHECK ("quantity" > 0),
  CONSTRAINT "chk_material_receipts_non_empty_meta" CHECK (
    length(btrim("idempotency_key")) > 0
    AND length(btrim("reference_code")) > 0
    AND length(btrim("delivery_date")) > 0
    AND length(btrim("created_by")) > 0
  )
);

CREATE INDEX IF NOT EXISTS "idx_material_receipts_category" ON "material_receipts" USING btree ("material_category");
CREATE INDEX IF NOT EXISTS "idx_material_receipts_product_id" ON "material_receipts" USING btree ("product_id");
CREATE INDEX IF NOT EXISTS "idx_material_receipts_plastic_part_id" ON "material_receipts" USING btree ("plastic_part_id");
CREATE INDEX IF NOT EXISTS "idx_material_receipts_created_at" ON "material_receipts" USING btree ("created_at");

-- 3. Create wrapping_operations table (1 PVC + 1 matching Plastic Part = 1 Finished Product)
CREATE TABLE IF NOT EXISTS "wrapping_operations" (
  "id" serial PRIMARY KEY NOT NULL,
  "idempotency_key" text NOT NULL,
  "product_id" integer NOT NULL REFERENCES "products"("id"),
  "plastic_part_id" integer NOT NULL REFERENCES "plastic_parts"("id"),
  "quantity" integer NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "wrapping_operations_idempotency_key_unique" UNIQUE("idempotency_key"),
  CONSTRAINT "chk_wrapping_operations_positive_qty" CHECK ("quantity" > 0),
  CONSTRAINT "chk_wrapping_operations_non_empty_meta" CHECK (
    length(btrim("idempotency_key")) > 0
    AND length(btrim("created_by")) > 0
  )
);

CREATE INDEX IF NOT EXISTS "idx_wrapping_operations_product_id" ON "wrapping_operations" USING btree ("product_id");
CREATE INDEX IF NOT EXISTS "idx_wrapping_operations_plastic_part_id" ON "wrapping_operations" USING btree ("plastic_part_id");
CREATE INDEX IF NOT EXISTS "idx_wrapping_operations_created_at" ON "wrapping_operations" USING btree ("created_at");

-- 4. Create inventory_adjustments table (Auditable stock corrections with mandatory reason)
CREATE TABLE IF NOT EXISTS "inventory_adjustments" (
  "id" serial PRIMARY KEY NOT NULL,
  "idempotency_key" text NOT NULL,
  "stock_category" text NOT NULL,
  "product_id" integer REFERENCES "products"("id"),
  "plastic_part_id" integer REFERENCES "plastic_parts"("id"),
  "previous_balance" integer NOT NULL,
  "new_balance" integer NOT NULL,
  "delta_quantity" integer NOT NULL,
  "reason" text NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "inventory_adjustments_idempotency_key_unique" UNIQUE("idempotency_key"),
  CONSTRAINT "chk_inventory_adjustments_category_ref" CHECK (
    (("stock_category" IN ('PVC', 'FINISHED_PRODUCT') AND "product_id" IS NOT NULL AND "plastic_part_id" IS NULL)
     OR ("stock_category" = 'PLASTIC_PART' AND "product_id" IS NULL AND "plastic_part_id" IS NOT NULL))
  ),
  CONSTRAINT "chk_inventory_adjustments_balances" CHECK (
    "previous_balance" >= 0
    AND "new_balance" >= 0
    AND "delta_quantity" <> 0
    AND "new_balance" = "previous_balance" + "delta_quantity"
  ),
  CONSTRAINT "chk_inventory_adjustments_mandatory_reason" CHECK (
    length(btrim("reason")) > 0
    AND length(btrim("idempotency_key")) > 0
    AND length(btrim("created_by")) > 0
  )
);

CREATE INDEX IF NOT EXISTS "idx_inventory_adjustments_stock_category" ON "inventory_adjustments" USING btree ("stock_category");
CREATE INDEX IF NOT EXISTS "idx_inventory_adjustments_product_id" ON "inventory_adjustments" USING btree ("product_id");
CREATE INDEX IF NOT EXISTS "idx_inventory_adjustments_plastic_part_id" ON "inventory_adjustments" USING btree ("plastic_part_id");
CREATE INDEX IF NOT EXISTS "idx_inventory_adjustments_created_at" ON "inventory_adjustments" USING btree ("created_at");

-- 5. Safely extend stock_movements table (non-destructive)
ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "stock_category" text DEFAULT 'FINISHED_PRODUCT' NOT NULL,
  ADD COLUMN IF NOT EXISTS "plastic_part_id" integer REFERENCES "plastic_parts"("id"),
  ADD COLUMN IF NOT EXISTS "receipt_id" integer UNIQUE REFERENCES "material_receipts"("id"),
  ADD COLUMN IF NOT EXISTS "wrapping_id" integer REFERENCES "wrapping_operations"("id"),
  ADD COLUMN IF NOT EXISTS "adjustment_id" integer UNIQUE REFERENCES "inventory_adjustments"("id"),
  ADD COLUMN IF NOT EXISTS "reason" text;

ALTER TABLE "stock_movements"
  ALTER COLUMN "product_id" DROP NOT NULL,
  ALTER COLUMN "reference_transaction_id" DROP NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_stock_movements_plastic_part_id" ON "stock_movements" USING btree ("plastic_part_id");
CREATE INDEX IF NOT EXISTS "idx_stock_movements_stock_category" ON "stock_movements" USING btree ("stock_category");
CREATE INDEX IF NOT EXISTS "idx_stock_movements_movement_type" ON "stock_movements" USING btree ("movement_type");
CREATE INDEX IF NOT EXISTS "idx_stock_movements_wrapping_id" ON "stock_movements" USING btree ("wrapping_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_wrapping_category_type" ON "stock_movements" USING btree ("wrapping_id", "stock_category", "movement_type");

-- Ensure all existing 47 movements are classified as FINISHED_PRODUCT
UPDATE "stock_movements"
SET "stock_category" = 'FINISHED_PRODUCT'
WHERE "stock_category" IS NULL OR "stock_category" = '';

-- Add CHECK constraints to stock_movements idempotently
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_stock_movements_category_target') THEN
    ALTER TABLE "stock_movements"
      ADD CONSTRAINT "chk_stock_movements_category_target" CHECK (
        (("stock_category" IN ('PVC', 'FINISHED_PRODUCT') AND "product_id" IS NOT NULL AND "plastic_part_id" IS NULL)
         OR ("stock_category" = 'PLASTIC_PART' AND "product_id" IS NULL AND "plastic_part_id" IS NOT NULL))
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_stock_movements_single_tx_ref') THEN
    ALTER TABLE "stock_movements"
      ADD CONSTRAINT "chk_stock_movements_single_tx_ref" CHECK (
        num_nonnulls("reference_transaction_id", "receipt_id", "wrapping_id", "adjustment_id") = 1
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_stock_movements_type_rules') THEN
    ALTER TABLE "stock_movements"
      ADD CONSTRAINT "chk_stock_movements_type_rules" CHECK (
        (("movement_type" = 'PRODUCTION_IN' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" > 0 AND "reference_transaction_id" IS NOT NULL)
         OR ("movement_type" = 'PVC_RECEIPT' AND "stock_category" = 'PVC' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
         OR ("movement_type" = 'PLASTIC_PART_RECEIPT' AND "stock_category" = 'PLASTIC_PART' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
         OR ("movement_type" = 'PVC_CONSUMPTION' AND "stock_category" = 'PVC' AND "quantity" < 0 AND "wrapping_id" IS NOT NULL)
         OR ("movement_type" = 'PLASTIC_PART_CONSUMPTION' AND "stock_category" = 'PLASTIC_PART' AND "quantity" < 0 AND "wrapping_id" IS NOT NULL)
         OR ("movement_type" = 'FINISHED_PRODUCT_CREATION' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" > 0 AND "wrapping_id" IS NOT NULL)
         OR ("movement_type" = 'POSITIVE_ADJUSTMENT' AND "quantity" > 0 AND "adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0)
         OR ("movement_type" = 'NEGATIVE_ADJUSTMENT' AND "quantity" < 0 AND "adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0)
         OR ("movement_type" = 'INVENTORY_ADJUSTMENT' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" <> 0 AND ("reference_transaction_id" IS NOT NULL OR ("adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0))))
      );
  END IF;
END $$;

-- 6. Idempotent Seeding of the 4 Canonical Plastic Part Variants
INSERT INTO "plastic_parts" ("code", "name", "drive_config", "side", "is_active")
VALUES
  ('PLASTIC-DRIVER-LHD', 'Driver LHD', 'LHD', 'DRIVER', true),
  ('PLASTIC-DRIVER-RHD', 'Driver RHD', 'RHD', 'DRIVER', true),
  ('PLASTIC-PASSENGER-LHD', 'Passenger LHD', 'LHD', 'PASSENGER', true),
  ('PLASTIC-PASSENGER-RHD', 'Passenger RHD', 'RHD', 'PASSENGER', true)
ON CONFLICT ("code") DO UPDATE SET
  "name" = EXCLUDED."name",
  "drive_config" = EXCLUDED."drive_config",
  "side" = EXCLUDED."side",
  "is_active" = true;

COMMIT;
