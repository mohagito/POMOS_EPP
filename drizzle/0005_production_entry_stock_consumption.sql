-- =============================================================================
-- POMOS Task 3 Forward Migration: Production Entry Material Consumption
-- Target Database: cloud_sql_development_database (PostgreSQL)
-- Safe & Non-Destructive: Preserves all existing tables, constraints, and rows.
-- =============================================================================

BEGIN;

-- 1. Allow multiple stock_movements rows per production_entries row
--    (PVC_CONSUMPTION + PLASTIC_PART_CONSUMPTION + PRODUCTION_IN),
--    while enforcing uniqueness per (reference_transaction_id, stock_category, movement_type).
ALTER TABLE "stock_movements"
  DROP CONSTRAINT IF EXISTS "stock_movements_reference_transaction_id_unique";

DROP INDEX IF EXISTS "stock_movements_reference_transaction_id_unique";

CREATE INDEX IF NOT EXISTS "idx_stock_movements_reference_transaction_id"
  ON "stock_movements" USING btree ("reference_transaction_id");

CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_ref_tx_category_type"
  ON "stock_movements" USING btree (
    "reference_transaction_id",
    "stock_category",
    "movement_type"
  );

-- 2. Update check constraints on stock_movements so PVC_CONSUMPTION and
--    PLASTIC_PART_CONSUMPTION can link either to wrapping_id OR reference_transaction_id,
--    and require production consumption rows to deduct strictly from PRODUCTION_LINE.
ALTER TABLE "stock_movements"
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_type_rules",
  DROP CONSTRAINT IF EXISTS "chk_stock_movements_location_rules";

ALTER TABLE "stock_movements"
  ADD CONSTRAINT "chk_stock_movements_type_rules" CHECK (
    (
      ("movement_type" = 'PRODUCTION_IN' AND "stock_category" = 'FINISHED_PRODUCT' AND "quantity" > 0 AND "reference_transaction_id" IS NOT NULL)
      OR ("movement_type" = 'PVC_RECEIPT' AND "stock_category" = 'PVC' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
      OR ("movement_type" = 'PLASTIC_PART_RECEIPT' AND "stock_category" = 'PLASTIC_PART' AND "quantity" > 0 AND "receipt_id" IS NOT NULL)
      OR ("movement_type" = 'WAREHOUSE_TO_LINE_TRANSFER' AND "stock_category" IN ('PVC', 'PLASTIC_PART') AND "quantity" > 0 AND "transfer_id" IS NOT NULL AND "source_location" = 'WAREHOUSE' AND "destination_location" = 'PRODUCTION_LINE')
      OR ("movement_type" = 'PVC_CONSUMPTION' AND "stock_category" = 'PVC' AND "quantity" < 0 AND ("wrapping_id" IS NOT NULL OR "reference_transaction_id" IS NOT NULL))
      OR ("movement_type" = 'PLASTIC_PART_CONSUMPTION' AND "stock_category" = 'PLASTIC_PART' AND "quantity" < 0 AND ("wrapping_id" IS NOT NULL OR "reference_transaction_id" IS NOT NULL))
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
      "movement_type" NOT IN ('PVC_CONSUMPTION', 'PLASTIC_PART_CONSUMPTION')
      OR "reference_transaction_id" IS NULL
      OR "stock_location" = 'PRODUCTION_LINE'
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
