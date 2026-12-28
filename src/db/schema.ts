import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// USERS: Linked to Firebase Auth UID
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  role: text('role').notNull().default('OPERATOR'),
  passwordHash: text('password_hash'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// PRODUCTS: Authoritative EPP NATUR product catalogue (12 references used for PVC & FINISHED_PRODUCT)
export const products = pgTable(
  'products',
  {
    id: serial('id').primaryKey(),
    reference: text('reference').notNull().unique(),
    denomination: text('denomination').notNull(),
    color: text('color').notNull(),
    imageUrl: text('image_url').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [index('idx_products_reference').on(table.reference)]
);

// PLASTIC_PARTS: 4 canonical incoming Plastic Part variants (Driver LHD, Driver RHD, Passenger LHD, Passenger RHD)
export const plasticParts = pgTable(
  'plastic_parts',
  {
    id: serial('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    driveConfig: text('drive_config').notNull(),
    side: text('side').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_plastic_parts_code').on(table.code),
    check(
      'chk_plastic_parts_code',
      sql`${table.code} IN ('PLASTIC-DRIVER-LHD', 'PLASTIC-DRIVER-RHD', 'PLASTIC-PASSENGER-LHD', 'PLASTIC-PASSENGER-RHD')`
    ),
    check(
      'chk_plastic_parts_drive_config',
      sql`${table.driveConfig} IN ('LHD', 'RHD')`
    ),
    check(
      'chk_plastic_parts_side',
      sql`${table.side} IN ('DRIVER', 'PASSENGER')`
    ),
  ]
);

// QR_CODES: Individual piece QR labels with lifecycle status (GENERATED | USED | VOID)
export const qrCodes = pgTable(
  'qr_codes',
  {
    id: serial('id').primaryKey(),
    uniqueToken: text('unique_token').notNull().unique(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    serialNumber: text('serial_number').notNull().unique(),
    status: text('status').notNull().default('GENERATED'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    usedAt: timestamp('used_at'),
    voidedAt: timestamp('voided_at'),
  },
  (table) => [
    index('idx_qr_codes_unique_token').on(table.uniqueToken),
    index('idx_qr_codes_product_id').on(table.productId),
    index('idx_qr_codes_status').on(table.status),
    index('idx_qr_codes_created_at').on(table.createdAt),
  ]
);

// PRODUCTION_ENTRIES: 1 QR Code = 1 Physical Piece = 1 PCS
export const productionEntries = pgTable(
  'production_entries',
  {
    id: serial('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    qrCodeId: integer('qr_code_id').references(() => qrCodes.id),
    qrCode: text('qr_code').notNull().unique(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    quantity: integer('quantity').notNull().default(1),
    operatorId: text('operator_id'),
    status: text('status').notNull().default('APPROVED'),
    qrMetadata: text('qr_metadata'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_production_entries_qr_code').on(table.qrCode),
    index('idx_production_entries_qr_code_id').on(table.qrCodeId),
    index('idx_production_entries_product_id').on(table.productId),
    index('idx_production_entries_created_at').on(table.createdAt),
    index('idx_production_entries_created_id').on(table.createdAt, table.id),
  ]
);

// MATERIAL_RECEIPTS: Incoming PVC and Plastic Part deliveries
export const materialReceipts = pgTable(
  'material_receipts',
  {
    id: serial('id').primaryKey(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    materialCategory: text('material_category').notNull(),
    productId: integer('product_id').references(() => products.id),
    plasticPartId: integer('plastic_part_id').references(() => plasticParts.id),
    referenceCode: text('reference_code').notNull(),
    quantity: integer('quantity').notNull(),
    deliveryDate: date('delivery_date', { mode: 'string' }).notNull(),
    supplier: text('supplier'),
    notes: text('notes'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_material_receipts_category').on(table.materialCategory),
    index('idx_material_receipts_product_id').on(table.productId),
    index('idx_material_receipts_plastic_part_id').on(table.plasticPartId),
    index('idx_material_receipts_created_at').on(table.createdAt),
    index('idx_material_receipts_created_id').on(table.createdAt, table.id),
    check(
      'chk_material_receipts_category_ref',
      sql`((${table.materialCategory} = 'PVC' AND ${table.productId} IS NOT NULL AND ${table.plasticPartId} IS NULL) OR (${table.materialCategory} = 'PLASTIC_PART' AND ${table.productId} IS NULL AND ${table.plasticPartId} IS NOT NULL))`
    ),
    check('chk_material_receipts_positive_qty', sql`${table.quantity} > 0`),
    check(
      'chk_material_receipts_non_empty_meta',
      sql`length(btrim(${table.idempotencyKey})) > 0 AND length(btrim(${table.referenceCode})) > 0 AND length(btrim(${table.createdBy})) > 0`
    ),
  ]
);

// INCOMING_MATERIAL_BATCHES: Per-package (100 PCS max) unique QR labels for incoming receipts
export const incomingMaterialBatches = pgTable(
  'incoming_material_batches',
  {
    id: serial('id').primaryKey(),
    batchCode: text('batch_code').notNull().unique(),
    receiptId: integer('receipt_id')
      .notNull()
      .references(() => materialReceipts.id),
    materialCategory: text('material_category').notNull(),
    productId: integer('product_id').references(() => products.id),
    plasticPartId: integer('plastic_part_id').references(() => plasticParts.id),
    referenceCode: text('reference_code').notNull(),
    referenceName: text('reference_name').notNull(),
    packageIndex: integer('package_index').notNull(),
    totalPackages: integer('total_packages').notNull(),
    packageQuantity: integer('package_quantity').notNull(),
    deliveryDate: date('delivery_date', { mode: 'string' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_incoming_material_batches_receipt_id').on(table.receiptId),
    index('idx_incoming_material_batches_batch_code').on(table.batchCode),
    index('idx_incoming_material_batches_reference_code').on(
      table.referenceCode
    ),
    uniqueIndex('uq_incoming_material_batches_receipt_pkg_idx').on(
      table.receiptId,
      table.packageIndex
    ),
    check(
      'chk_incoming_batches_category_ref',
      sql`((${table.materialCategory} = 'PVC' AND ${table.productId} IS NOT NULL AND ${table.plasticPartId} IS NULL) OR (${table.materialCategory} = 'PLASTIC_PART' AND ${table.productId} IS NULL AND ${table.plasticPartId} IS NOT NULL))`
    ),
    check(
      'chk_incoming_batches_qty_range',
      sql`${table.packageQuantity} > 0 AND ${table.packageQuantity} <= 100`
    ),
    check(
      'chk_incoming_batches_pkg_indices',
      sql`${table.packageIndex} >= 1 AND ${table.totalPackages} >= ${table.packageIndex}`
    ),
  ]
);

// WRAPPING_OPERATIONS: 1 PVC + 1 matching Plastic Part = 1 Finished Product
export const wrappingOperations = pgTable(
  'wrapping_operations',
  {
    id: serial('id').primaryKey(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    plasticPartId: integer('plastic_part_id')
      .notNull()
      .references(() => plasticParts.id),
    quantity: integer('quantity').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_wrapping_operations_product_id').on(table.productId),
    index('idx_wrapping_operations_plastic_part_id').on(table.plasticPartId),
    index('idx_wrapping_operations_created_at').on(table.createdAt),
    check('chk_wrapping_operations_positive_qty', sql`${table.quantity} > 0`),
    check(
      'chk_wrapping_operations_non_empty_meta',
      sql`length(btrim(${table.idempotencyKey})) > 0 AND length(btrim(${table.createdBy})) > 0`
    ),
  ]
);

// INVENTORY_ADJUSTMENTS: Auditable inventory corrections with mandatory reason
export const inventoryAdjustments = pgTable(
  'inventory_adjustments',
  {
    id: serial('id').primaryKey(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    stockCategory: text('stock_category').notNull(),
    productId: integer('product_id').references(() => products.id),
    plasticPartId: integer('plastic_part_id').references(() => plasticParts.id),
    previousBalance: integer('previous_balance').notNull(),
    newBalance: integer('new_balance').notNull(),
    deltaQuantity: integer('delta_quantity').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_inventory_adjustments_stock_category').on(table.stockCategory),
    index('idx_inventory_adjustments_product_id').on(table.productId),
    index('idx_inventory_adjustments_plastic_part_id').on(table.plasticPartId),
    index('idx_inventory_adjustments_created_at').on(table.createdAt),
    check(
      'chk_inventory_adjustments_category_ref',
      sql`((${table.stockCategory} IN ('PVC', 'FINISHED_PRODUCT') AND ${table.productId} IS NOT NULL AND ${table.plasticPartId} IS NULL) OR (${table.stockCategory} = 'PLASTIC_PART' AND ${table.productId} IS NULL AND ${table.plasticPartId} IS NOT NULL))`
    ),
    check(
      'chk_inventory_adjustments_balances',
      sql`${table.previousBalance} >= 0 AND ${table.newBalance} >= 0 AND ${table.deltaQuantity} <> 0 AND ${table.newBalance} = ${table.previousBalance} + ${table.deltaQuantity}`
    ),
    check(
      'chk_inventory_adjustments_mandatory_reason',
      sql`length(btrim(${table.reason})) > 0 AND length(btrim(${table.idempotencyKey})) > 0 AND length(btrim(${table.createdBy})) > 0`
    ),
  ]
);

// MATERIAL_TRANSFERS: Independent PVC or Plastic Part transfers from WAREHOUSE to PRODUCTION_LINE
export const materialTransfers = pgTable(
  'material_transfers',
  {
    id: serial('id').primaryKey(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    materialCategory: text('material_category').notNull(),
    productId: integer('product_id').references(() => products.id),
    plasticPartId: integer('plastic_part_id').references(() => plasticParts.id),
    referenceCode: text('reference_code').notNull(),
    quantity: integer('quantity').notNull(),
    sourceLocation: text('source_location').notNull().default('WAREHOUSE'),
    destinationLocation: text('destination_location')
      .notNull()
      .default('PRODUCTION_LINE'),
    notes: text('notes'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_material_transfers_category').on(table.materialCategory),
    index('idx_material_transfers_product_id').on(table.productId),
    index('idx_material_transfers_plastic_part_id').on(table.plasticPartId),
    index('idx_material_transfers_created_at').on(table.createdAt),
    index('idx_material_transfers_created_id').on(table.createdAt, table.id),
    check(
      'chk_material_transfers_category_ref',
      sql`((${table.materialCategory} = 'PVC' AND ${table.productId} IS NOT NULL AND ${table.plasticPartId} IS NULL) OR (${table.materialCategory} = 'PLASTIC_PART' AND ${table.productId} IS NULL AND ${table.plasticPartId} IS NOT NULL))`
    ),
    check('chk_material_transfers_positive_qty', sql`${table.quantity} > 0`),
    check(
      'chk_material_transfers_locations',
      sql`${table.sourceLocation} = 'WAREHOUSE' AND ${table.destinationLocation} = 'PRODUCTION_LINE' AND ${table.sourceLocation} <> ${table.destinationLocation}`
    ),
    check(
      'chk_material_transfers_non_empty_meta',
      sql`length(btrim(${table.idempotencyKey})) > 0 AND length(btrim(${table.referenceCode})) > 0 AND length(btrim(${table.createdBy})) > 0`
    ),
  ]
);

// STOCK_MOVEMENTS: Immutable stock ledger across PVC, PLASTIC_PART, and FINISHED_PRODUCT
export const stockMovements = pgTable(
  'stock_movements',
  {
    id: serial('id').primaryKey(),
    stockCategory: text('stock_category').notNull().default('FINISHED_PRODUCT'),
    stockLocation: text('stock_location').notNull().default('FINISHED_GOODS'),
    sourceLocation: text('source_location'),
    destinationLocation: text('destination_location'),
    productId: integer('product_id').references(() => products.id),
    plasticPartId: integer('plastic_part_id').references(() => plasticParts.id),
    movementType: text('movement_type').notNull().default('PRODUCTION_IN'),
    quantity: integer('quantity').notNull(),
    referenceTransactionId: integer('reference_transaction_id').references(
      () => productionEntries.id
    ),
    receiptId: integer('receipt_id').references(() => materialReceipts.id),
    wrappingId: integer('wrapping_id').references(() => wrappingOperations.id),
    adjustmentId: integer('adjustment_id').references(
      () => inventoryAdjustments.id
    ),
    transferId: integer('transfer_id').references(() => materialTransfers.id),
    reason: text('reason'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_stock_movements_product_id').on(table.productId),
    index('idx_stock_movements_plastic_part_id').on(table.plasticPartId),
    index('idx_stock_movements_stock_category').on(table.stockCategory),
    index('idx_stock_movements_stock_location').on(table.stockLocation),
    index('idx_stock_movements_cat_loc').on(
      table.stockCategory,
      table.stockLocation
    ),
    index('idx_stock_movements_cat_prod').on(
      table.stockCategory,
      table.productId
    ),
    index('idx_stock_movements_cat_pp').on(
      table.stockCategory,
      table.plasticPartId
    ),
    index('idx_stock_movements_movement_type').on(table.movementType),
    index('idx_stock_movements_wrapping_id').on(table.wrappingId),
    index('idx_stock_movements_reference_transaction_id').on(
      table.referenceTransactionId
    ),
    index('idx_stock_movements_created_at').on(table.createdAt),
    index('idx_stock_movements_created_id').on(table.createdAt, table.id),
    uniqueIndex('uq_stock_movements_receipt_id').on(table.receiptId),
    uniqueIndex('uq_stock_movements_adjustment_id').on(table.adjustmentId),
    uniqueIndex('uq_stock_movements_transfer_id').on(table.transferId),
    uniqueIndex('uq_stock_movements_ref_tx_category_type').on(
      table.referenceTransactionId,
      table.stockCategory,
      table.movementType
    ),
    uniqueIndex('uq_stock_movements_wrapping_category_type').on(
      table.wrappingId,
      table.stockCategory,
      table.movementType
    ),
    check(
      'chk_stock_movements_category_target',
      sql`((${table.stockCategory} IN ('PVC', 'FINISHED_PRODUCT') AND ${table.productId} IS NOT NULL AND ${table.plasticPartId} IS NULL) OR (${table.stockCategory} = 'PLASTIC_PART' AND ${table.productId} IS NULL AND ${table.plasticPartId} IS NOT NULL))`
    ),
    check(
      'chk_stock_movements_single_tx_ref',
      sql`num_nonnulls(${table.referenceTransactionId}, ${table.receiptId}, ${table.wrappingId}, ${table.adjustmentId}, ${table.transferId}) = 1`
    ),
    check(
      'chk_stock_movements_type_rules',
      sql`(
        (${table.movementType} = 'PRODUCTION_IN' AND ${table.stockCategory} = 'FINISHED_PRODUCT' AND ${table.quantity} > 0 AND ${table.referenceTransactionId} IS NOT NULL)
        OR (${table.movementType} = 'PVC_RECEIPT' AND ${table.stockCategory} = 'PVC' AND ${table.quantity} > 0 AND ${table.receiptId} IS NOT NULL)
        OR (${table.movementType} = 'PLASTIC_PART_RECEIPT' AND ${table.stockCategory} = 'PLASTIC_PART' AND ${table.quantity} > 0 AND ${table.receiptId} IS NOT NULL)
        OR (${table.movementType} = 'WAREHOUSE_TO_LINE_TRANSFER' AND ${table.stockCategory} IN ('PVC', 'PLASTIC_PART') AND ${table.quantity} > 0 AND ${table.transferId} IS NOT NULL AND ${table.sourceLocation} = 'WAREHOUSE' AND ${table.destinationLocation} = 'PRODUCTION_LINE')
        OR (${table.movementType} = 'PVC_CONSUMPTION' AND ${table.stockCategory} = 'PVC' AND ${table.quantity} < 0 AND (${table.wrappingId} IS NOT NULL OR ${table.referenceTransactionId} IS NOT NULL))
        OR (${table.movementType} = 'PLASTIC_PART_CONSUMPTION' AND ${table.stockCategory} = 'PLASTIC_PART' AND ${table.quantity} < 0 AND (${table.wrappingId} IS NOT NULL OR ${table.referenceTransactionId} IS NOT NULL))
        OR (${table.movementType} = 'FINISHED_PRODUCT_CREATION' AND ${table.stockCategory} = 'FINISHED_PRODUCT' AND ${table.quantity} > 0 AND ${table.wrappingId} IS NOT NULL)
        OR (${table.movementType} = 'POSITIVE_ADJUSTMENT' AND ${table.quantity} > 0 AND ${table.adjustmentId} IS NOT NULL AND ${table.reason} IS NOT NULL AND length(btrim(${table.reason})) > 0)
        OR (${table.movementType} = 'NEGATIVE_ADJUSTMENT' AND ${table.quantity} < 0 AND ${table.adjustmentId} IS NOT NULL AND ${table.reason} IS NOT NULL AND length(btrim(${table.reason})) > 0)
        OR (${table.movementType} = 'INVENTORY_ADJUSTMENT' AND ${table.stockCategory} = 'FINISHED_PRODUCT' AND ${table.quantity} <> 0 AND (${table.referenceTransactionId} IS NOT NULL OR (${table.adjustmentId} IS NOT NULL AND ${table.reason} IS NOT NULL AND length(btrim(${table.reason})) > 0)))
      )`
    ),
    check(
      'chk_stock_movements_location',
      sql`${table.stockLocation} IN ('WAREHOUSE', 'PRODUCTION_LINE', 'FINISHED_GOODS')`
    ),
    check(
      'chk_stock_movements_location_rules',
      sql`(
        (
          (${table.stockCategory} = 'FINISHED_PRODUCT' AND ${table.stockLocation} = 'FINISHED_GOODS')
          OR (${table.stockCategory} IN ('PVC', 'PLASTIC_PART') AND ${table.stockLocation} IN ('WAREHOUSE', 'PRODUCTION_LINE'))
        )
        AND (
          ${table.movementType} NOT IN ('PVC_RECEIPT', 'PLASTIC_PART_RECEIPT')
          OR ${table.stockLocation} = 'WAREHOUSE'
        )
        AND (
          ${table.movementType} NOT IN ('PVC_CONSUMPTION', 'PLASTIC_PART_CONSUMPTION')
          OR ${table.referenceTransactionId} IS NULL
          OR ${table.stockLocation} = 'PRODUCTION_LINE'
        )
        AND (
          ${table.movementType} <> 'WAREHOUSE_TO_LINE_TRANSFER'
          OR (
            ${table.stockLocation} = 'PRODUCTION_LINE'
            AND ${table.sourceLocation} = 'WAREHOUSE'
            AND ${table.destinationLocation} = 'PRODUCTION_LINE'
          )
        )
        AND (
          ${table.movementType} = 'WAREHOUSE_TO_LINE_TRANSFER'
          OR (${table.sourceLocation} IS NULL AND ${table.destinationLocation} IS NULL)
        )
      )`
    ),
  ]
);

export const productsRelations = relations(products, ({ many }) => ({
  qrCodes: many(qrCodes),
  productionEntries: many(productionEntries),
  stockMovements: many(stockMovements),
  materialReceipts: many(materialReceipts),
  materialTransfers: many(materialTransfers),
  wrappingOperations: many(wrappingOperations),
  inventoryAdjustments: many(inventoryAdjustments),
}));

export const plasticPartsRelations = relations(plasticParts, ({ many }) => ({
  stockMovements: many(stockMovements),
  materialReceipts: many(materialReceipts),
  materialTransfers: many(materialTransfers),
  wrappingOperations: many(wrappingOperations),
  inventoryAdjustments: many(inventoryAdjustments),
}));

export const qrCodesRelations = relations(qrCodes, ({ one }) => ({
  product: one(products, {
    fields: [qrCodes.productId],
    references: [products.id],
  }),
  productionEntry: one(productionEntries, {
    fields: [qrCodes.id],
    references: [productionEntries.qrCodeId],
  }),
}));

export const productionEntriesRelations = relations(
  productionEntries,
  ({ one, many }) => ({
    product: one(products, {
      fields: [productionEntries.productId],
      references: [products.id],
    }),
    qrRecord: one(qrCodes, {
      fields: [productionEntries.qrCodeId],
      references: [qrCodes.id],
    }),
    stockMovements: many(stockMovements),
  })
);

export const materialReceiptsRelations = relations(
  materialReceipts,
  ({ one, many }) => ({
    product: one(products, {
      fields: [materialReceipts.productId],
      references: [products.id],
    }),
    plasticPart: one(plasticParts, {
      fields: [materialReceipts.plasticPartId],
      references: [plasticParts.id],
    }),
    stockMovements: many(stockMovements),
    batches: many(incomingMaterialBatches),
  })
);

export const incomingMaterialBatchesRelations = relations(
  incomingMaterialBatches,
  ({ one }) => ({
    receipt: one(materialReceipts, {
      fields: [incomingMaterialBatches.receiptId],
      references: [materialReceipts.id],
    }),
    product: one(products, {
      fields: [incomingMaterialBatches.productId],
      references: [products.id],
    }),
    plasticPart: one(plasticParts, {
      fields: [incomingMaterialBatches.plasticPartId],
      references: [plasticParts.id],
    }),
  })
);

export const materialTransfersRelations = relations(
  materialTransfers,
  ({ one, many }) => ({
    product: one(products, {
      fields: [materialTransfers.productId],
      references: [products.id],
    }),
    plasticPart: one(plasticParts, {
      fields: [materialTransfers.plasticPartId],
      references: [plasticParts.id],
    }),
    stockMovements: many(stockMovements),
  })
);

export const wrappingOperationsRelations = relations(
  wrappingOperations,
  ({ one, many }) => ({
    product: one(products, {
      fields: [wrappingOperations.productId],
      references: [products.id],
    }),
    plasticPart: one(plasticParts, {
      fields: [wrappingOperations.plasticPartId],
      references: [plasticParts.id],
    }),
    stockMovements: many(stockMovements),
  })
);

export const inventoryAdjustmentsRelations = relations(
  inventoryAdjustments,
  ({ one, many }) => ({
    product: one(products, {
      fields: [inventoryAdjustments.productId],
      references: [products.id],
    }),
    plasticPart: one(plasticParts, {
      fields: [inventoryAdjustments.plasticPartId],
      references: [plasticParts.id],
    }),
    stockMovements: many(stockMovements),
  })
);

export const stockMovementsRelations = relations(stockMovements, ({ one }) => ({
  product: one(products, {
    fields: [stockMovements.productId],
    references: [products.id],
  }),
  plasticPart: one(plasticParts, {
    fields: [stockMovements.plasticPartId],
    references: [plasticParts.id],
  }),
  productionEntry: one(productionEntries, {
    fields: [stockMovements.referenceTransactionId],
    references: [productionEntries.id],
  }),
  receipt: one(materialReceipts, {
    fields: [stockMovements.receiptId],
    references: [materialReceipts.id],
  }),
  transfer: one(materialTransfers, {
    fields: [stockMovements.transferId],
    references: [materialTransfers.id],
  }),
  wrappingOperation: one(wrappingOperations, {
    fields: [stockMovements.wrappingId],
    references: [wrappingOperations.id],
  }),
  adjustment: one(inventoryAdjustments, {
    fields: [stockMovements.adjustmentId],
    references: [inventoryAdjustments.id],
  }),
}));
