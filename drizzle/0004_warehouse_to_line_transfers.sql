-- =============================================================================
-- POMOS Task 2 Forward Migration: Warehouse to Production Line Transfers
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Safe & Non-Destructive: Preserves all existing tables, constraints, and rows.
-- =============================================================================

BEGIN;

-- 1. Create material_transfers table (independent PVC or Plastic Part transfers)
CREATE TABLE IF NOT EXISTS "material_transfers" (
  "id" serial PRIMARY KEY NOT NULL,
  "idempotency_key" text NOT NULL,
  "material_category" text NOT NULL,
  "product_id" integer REFERENCES "products"("id"),
  "plastic_part_id" integer REFERENCES "plastic_parts"("id"),
  "reference_code" text NOT NULL,
  "quantity" integer NOT NULL,
  "source_location" text DEFAULT 'WAREHOUSE' NOT NULL,
  "destination_location" text DEFAULT 'PRODUCTION_LINE' NOT NULL,
  "notes" text,
  "created_by" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "material_transfers_idempotency_key_unique" UNIQUE("idempotency_key"),
  CONSTRAINT "chk_material_transfers_category_ref" CHECK (
    (
      ("material_category" = 'PVC' AND "product_id" IS NOT NULL AND "plastic_part_id" IS NULL)
      OR ("material_category" = 'PLASTIC_PART' AND "product_id" IS NULL AND "plastic_part_id" IS NOT NULL)
    )
  ),
  CONSTRAINT "chk_material_transfers_positive_qty" CHECK ("quantity" > 0),
  CONSTRAINT "chk_material_transfers_locations" CHECK (
    "source_location" = 'WAREHOUSE'
    AND "destination_location" = 'PRODUCTION_LINE'
    AND "source_location" <> "destination_location"
  ),
  CONSTRAINT "chk_material_transfers_non_empty_meta" CHECK (
    length(btrim("idempotency_key")) > 0
    AND length(btrim("reference_code")) > 0
    AND length(btrim("created_by")) > 0
  )
);

CREATE INDEX IF NOT EXISTS "idx_material_transfers_category"
  ON "material_transfers" USING btree ("material_category");
CREATE INDEX IF NOT EXISTS "idx_material_transfers_product_id"
  ON "material_transfers" USING btree ("product_id");
CREATE INDEX IF NOT EXISTS "idx_material_transfers_plastic_part_id"
  ON "material_transfers" USING btree ("plastic_part_id");
CREATE INDEX IF NOT EXISTS "idx_material_transfers_created_at"
  ON "material_transfers" USING btree ("created_at");

-- 2. Extend stock_movements for one-row traceable transfer ledger entries
ALTER TABLE "stock_movements"
  ADD COLUMN IF NOT EXISTS "transfer_id" integer REFERENCES "material_transfers"("id"),
  ADD COLUMN IF NOT EXISTS "source_location" text,
  ADD COLUMN IF NOT EXISTS "destination_location" text;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_transfer_id"
  ON "stock_movements" USING btree ("transfer_id");

-- 3. Safely update stock_movements check constraints to support WAREHOUSE_TO_LINE_TRANSFER
ALTER TABLE "stock_movements"
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_single_tx_ref",
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_type_rules",
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_location_rules";

ALTER TABLE "stock_movements"
  ADD CONSTRAINT "chk_stock_movements_single_tx_ref" CHECK (
    num_nonnulls(
      "reference_transaction_id",
      "receipt_id",
      "wrapping_id",
      "adjustment_id",
      "transfer_id"
    ) = 1
  ),
  ADD CONSTRAINT "chk_stock_movements_type_rules" CHECK (
    (
      ("movement_type" = 'PRODUCTION_IN' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" > 0 AND "reference_transaction_id" IS NOT NULL)
      OR ("movement_type" = 'PVC_RECEIPT' AND "stock_category" = 'PVC' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
      OR ("movement_type" = 'PLASTIC_PART_RECEIPT' AND "stock_category" = 'PLASTIC_PART' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
      OR ("movement_type" = 'WAREHOUSE_TO_LINE_TRANSFER' AND "stock_category" IN ('PVC', 'PLASTIC_PART') AND "quantity" > 0 AND "transfer_id" IS NOT NULL AND "source_location" = 'WAREHOUSE' AND "destination_location" = 'PRODUCTION_LINE')
      OR ("movement_type" = 'PVC_CONSUMPTION' AND "stock_category" = 'PVC' AND "quantity" < 0 AND "wrapping_id" IS NOT NULL)
      OR ("movement_type" = 'PLASTIC_PART_CONSUMPTION' AND "stock_category" = 'PLASTIC_PART' AND "quantity" < 0 AND "wrapping_id" IS NOT NULL)
      OR ("movement_type" = 'FINISHED_PRODUCT_CREATION' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" > 0 AND "wrapping_id" IS NOT NULL)
      OR ("movement_type" = 'POSITIVE_ADJUSTMENT' AND "quantity" > 0 AND "adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0)
      OR ("movement_type" = 'NEGATIVE_ADJUSTMENT' AND "quantity" < 0 AND "adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0)
      OR ("movement_type" = 'INVENTORY_ADJUSTMENT' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" <> 0 AND ("reference_transaction_id" IS NOT NULL OR ("adjustment_id" IS NOT NULL AND "reason" IS NOT NULL AND length(btrim("reason")) > 0)))
    )
  ),
  ADD CONSTRAINT "chk_stock_movements_location_rules" CHECK (
    (
      ("stock_category" = 'FINISHED_PRODUCT' AND "stock_location" = 'FINISHED_GOODS')
      OR ("stock_category" IN ('PVC', 'PLASTIC_PART') AND "stock_location" IN ('WAREHOUSE', 'PRODUCTION_LINE'))
    )
    AND (
      "movement_type" NOT IN ('PVC_RECEIPT', 'PLASTIC_PART_RECEIPT')
      OR "stock_location" = 'WAREHOUSE'
    )
    AND (
      "movement_type" <> 'WAREHOUSE_TO_LINE_TRANSFER'
      OR (
        "stock_location" = 'PRODUCTION_LINE'
        AND "source_location" = 'WAREHOUSE'
        AND "destination_location" = 'PRODUCTION_LINE'
      )
    )
    AND (
      "movement_type" = 'WAREHOUSE_TO_LINE_TRANSFER'
      OR ("source_location" IS NULL AND "destination_location" IS NULL)
    )
  );

COMMIT;
