CREATE TABLE IF NOT EXISTS "incoming_material_batches" (
  "id" serial PRIMARY KEY NOT NULL,
  "batch_code" text NOT NULL,
  "receipt_id" integer NOT NULL,
  "material_category" text NOT NULL,
  "product_id" integer,
  "plastic_part_id" integer,
  "reference_code" text NOT NULL,
  "reference_name" text NOT NULL,
  "package_index" integer NOT NULL,
  "total_packages" integer NOT NULL,
  "package_quantity" integer NOT NULL,
  "delivery_date" date NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "incoming_material_batches_batch_code_unique" UNIQUE("batch_code"),
  CONSTRAINT "incoming_material_batches_receipt_id_material_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."material_receipts"("id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "incoming_material_batches_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "incoming_material_batches_plastic_part_id_plastic_parts_id_fk" FOREIGN KEY ("plastic_part_id") REFERENCES "public"."plastic_parts"("id") ON DELETE no action ON UPDATE no action,
  CONSTRAINT "chk_incoming_batches_category_ref" CHECK ((("material_category" = 'PVC' AND "product_id" IS NOT NULL AND "plastic_part_id" IS NULL) OR ("material_category" = 'PLASTIC_PART' AND "product_id" IS NULL AND "plastic_part_id" IS NOT NULL))),
  CONSTRAINT "chk_incoming_batches_qty_range" CHECK ("package_quantity" > 0 AND "package_quantity" <= 100),
  CONSTRAINT "chk_incoming_batches_pkg_indices" CHECK ("package_index" >= 1 AND "total_packages" >= "package_index")
);

CREATE INDEX IF NOT EXISTS "idx_incoming_material_batches_receipt_id" ON "incoming_material_batches" USING btree ("receipt_id");
CREATE INDEX IF NOT EXISTS "idx_incoming_material_batches_batch_code" ON "incoming_material_batches" USING btree ("batch_code");
CREATE INDEX IF NOT EXISTS "idx_incoming_material_batches_reference_code" ON "incoming_material_batches" USING btree ("reference_code");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_incoming_material_batches_receipt_pkg_idx" ON "incoming_material_batches" USING btree ("receipt_id","package_index");
