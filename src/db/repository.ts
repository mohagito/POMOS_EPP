import { randomBytes } from 'crypto';
import { and, asc, desc, eq, inArray, sum, count, or, sql } from 'drizzle-orm';
import { db, isTransientConnectionError } from './index.ts';
import {
  incomingMaterialBatches,
  inventoryAdjustments,
  materialReceipts,
  materialTransfers,
  plasticParts,
  products,
  productionEntries,
  qrCodes,
  stockMovements,
  wrappingOperations,
} from './schema.ts';
import {
  AUTHORITATIVE_CATALOGUE,
  CANONICAL_PLASTIC_PARTS,
} from '../config/catalogueData.ts';
import {
  AccountRole,
  ApproveQrProductionResponse,
  AuthenticatedDomainActor,
  BatchReceiptLineItemInput,
  CatalogueImportItem,
  DirectProductionMaterialBalances,
  DriveConfig,
  IncomingBatchTraceabilityResult,
  IncomingMaterialBatchRecord,
  IncomingMaterialCategory,
  InventoryAdjustmentRecord,
  MaterialReceiptRecord,
  MaterialTransferRecord,
  PlasticPartWithStock,
  ProductionEntryRecord,
  ProductWithStock,
  PvcProductWithStock,
  QrCodeRecord,
  QrIdentificationResponse,
  QrLifecycleStatus,
  StockCategory,
  StockLocation,
  StockMovementHistoryFilter,
  StockMovementHistoryRecord,
  StockMovementType,
  StockTransactionType,
  VehicleSide,
  WrappingMovementSummary,
  WrappingOperationRecord,
} from '../types/index.ts';
import {
  normalizeReference,
  validateQrTokenSyntax,
} from '../validation/productionValidation.ts';

export type DbTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];
export type DbExecutor = typeof db | DbTransaction;

let defaultTestExecutor: DbExecutor | null = null;

export function setDefaultTestExecutor(executor: DbExecutor | null): void {
  defaultTestExecutor = executor;
}

function resolveExecutor(executor?: DbExecutor): DbExecutor {
  return executor ?? defaultTestExecutor ?? db;
}

async function withTransaction<T>(
  executor: DbExecutor | undefined,
  fn: (tx: DbTransaction) => Promise<T>
): Promise<T> {
  const target = resolveExecutor(executor);
  try {
    return await target.transaction(fn);
  } catch (err) {
    if (target === db && isTransientConnectionError(err)) {
      return await target.transaction(fn);
    }
    throw err;
  }
}

export class DomainOperationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 400, code = 'VALIDATION_ERROR') {
    super(message);
    this.name = 'DomainOperationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const UNSAFE_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

function assertSafeBoundedText(
  value: string,
  fieldLabel: string,
  maxLength: number,
  errorCode = 'INVALID_INPUT'
): string {
  if (UNSAFE_CONTROL_CHARS_RE.test(value)) {
    throw new DomainOperationError(
      `${fieldLabel} contains invalid control characters.`,
      400,
      errorCode
    );
  }
  if (value.length > maxLength) {
    throw new DomainOperationError(
      `${fieldLabel} exceeds maximum length of ${maxLength} characters.`,
      400,
      errorCode
    );
  }
  return value;
}

let catalogueInitialized = false;
let plasticPartsInitialized = false;

export async function ensurePlasticPartsSeeded(): Promise<void> {
  if (plasticPartsInitialized) return;
  try {
    await db.transaction(async (tx) => {
      for (const item of CANONICAL_PLASTIC_PARTS) {
        await tx
          .insert(plasticParts)
          .values({
            code: item.code,
            name: item.name,
            driveConfig: item.driveConfig,
            side: item.side,
            isActive: true,
          })
          .onConflictDoUpdate({
            target: plasticParts.code,
            set: {
              name: item.name,
              driveConfig: item.driveConfig,
              side: item.side,
              isActive: true,
            },
          });
      }
    });
    plasticPartsInitialized = true;
  } catch (error) {
    console.error('Database query failed in ensurePlasticPartsSeeded:', error);
    throw new Error('Failed to seed canonical plastic parts.', {
      cause: error,
    });
  }
}

export async function ensureCatalogueInitialized(): Promise<void> {
  if (catalogueInitialized && plasticPartsInitialized) return;
  try {
    const existing = await db
      .select({ id: products.id })
      .from(products)
      .limit(1);
    if (existing.length === 0) {
      await upsertCatalogueBatch(AUTHORITATIVE_CATALOGUE);
    }
    await ensurePlasticPartsSeeded();
    catalogueInitialized = true;
  } catch (error) {
    console.error('Database query failed in ensureCatalogueInitialized:', error);
    throw new Error('Database initialization failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function upsertCatalogueBatch(
  items: CatalogueImportItem[]
): Promise<number> {
  try {
    let processed = 0;
    await db.transaction(async (tx) => {
      for (const item of items) {
        await tx
          .insert(products)
          .values({
            reference: item.reference,
            denomination: item.denomination,
            color: item.color,
            imageUrl: item.imageUrl,
            isActive: true,
          })
          .onConflictDoUpdate({
            target: products.reference,
            set: {
              denomination: item.denomination,
              color: item.color,
              imageUrl: item.imageUrl,
              isActive: true,
              updatedAt: new Date(),
            },
          });
        processed++;
      }
    });
    catalogueInitialized = true;
    return processed;
  } catch (error) {
    console.error('Database transaction failed in upsertCatalogueBatch:', error);
    throw new Error('Failed to synchronize product catalogue.', {
      cause: error,
    });
  }
}

export function parseProductDriveAndSide(denomination: string): {
  driveConfig: DriveConfig;
  side: VehicleSide;
  compatiblePlasticPartCode: string;
} {
  const upper = String(denomination || '').trim().toUpperCase();
  const hasLhd = /\bLHD\b/.test(upper);
  const hasRhd = /\bRHD\b/.test(upper);
  if ((hasLhd && hasRhd) || (!hasLhd && !hasRhd)) {
    throw new DomainOperationError(
      `Unable to determine drive configuration (LHD/RHD) from product denomination "${denomination}".`,
      400,
      'INVALID_PRODUCT_DRIVE_CONFIG'
    );
  }
  const driveConfig: DriveConfig = hasLhd ? 'LHD' : 'RHD';

  const hasDriver = /\bDRIVER\b/.test(upper);
  const hasPassenger = /\bPASSENGER\b/.test(upper);
  if ((hasDriver && hasPassenger) || (!hasDriver && !hasPassenger)) {
    throw new DomainOperationError(
      `Unable to determine side (DRIVER/PASSENGER) from product denomination "${denomination}".`,
      400,
      'INVALID_PRODUCT_SIDE'
    );
  }
  const side: VehicleSide = hasDriver ? 'DRIVER' : 'PASSENGER';

  return {
    driveConfig,
    side,
    compatiblePlasticPartCode: `PLASTIC-${side}-${driveConfig}`,
  };
}

function assertManagerRole(actor?: AuthenticatedDomainActor | null): string {
  if (!actor || !actor.email || !actor.email.trim()) {
    throw new DomainOperationError(
      'Authenticated manager identity is required.',
      401,
      'MISSING_MANAGER_IDENTITY'
    );
  }
  if (actor.role !== 'MANAGER') {
    throw new DomainOperationError(
      'Forbidden: Manager permissions are required for this operation.',
      403,
      'INSUFFICIENT_PERMISSIONS'
    );
  }
  return actor.email.trim();
}

function assertOperatorOrManagerRole(
  actor?: AuthenticatedDomainActor | null
): string {
  if (!actor || !actor.email || !actor.email.trim()) {
    throw new DomainOperationError(
      'Authenticated operator or manager identity is required.',
      401,
      'MISSING_OPERATOR_IDENTITY'
    );
  }
  if (actor.role !== 'OPERATOR' && actor.role !== 'MANAGER') {
    throw new DomainOperationError(
      'Forbidden: Operator or Manager permissions are required for this operation.',
      403,
      'INSUFFICIENT_PERMISSIONS'
    );
  }
  return actor.email.trim();
}

function validateIsoDeliveryDate(rawDate: string): string {
  const clean = String(rawDate || '').trim();
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new DomainOperationError(
      'Delivery date must be a valid date in YYYY-MM-DD format.',
      400,
      'INVALID_DELIVERY_DATE'
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    throw new DomainOperationError(
      `Invalid calendar delivery date "${clean}".`,
      400,
      'INVALID_DELIVERY_DATE'
    );
  }
  return clean;
}

export async function getFinishedProductStock(
  executor?: DbExecutor
): Promise<ProductWithStock[]> {
  const runner = resolveExecutor(executor);
  try {
    const queryProducts = async () => {
      const result = await runner.execute(sql`
        SELECT
          p.id,
          p.reference,
          p.denomination,
          p.color,
          p.image_url,
          p.is_active,
          p.created_at,
          p.updated_at,
          COALESCE(sm.total_quantity, 0)::int AS stock_balance,
          COALESCE(sm.movement_count, 0)::int AS movement_count,
          COALESCE(qr.generated_cnt, 0)::int AS generated_qr_count,
          COALESCE(qr.used_cnt, 0)::int AS used_qr_count
        FROM products p
        LEFT JOIN (
          SELECT
            product_id,
            SUM(quantity)::int AS total_quantity,
            COUNT(id)::int AS movement_count
          FROM stock_movements
          WHERE stock_category = 'FINISHED_PRODUCT'
          GROUP BY product_id
        ) sm ON sm.product_id = p.id
        LEFT JOIN (
          SELECT
            product_id,
            COUNT(id) FILTER (WHERE status = 'GENERATED')::int AS generated_cnt,
            COUNT(id) FILTER (WHERE status = 'USED')::int AS used_cnt
          FROM qr_codes
          GROUP BY product_id
        ) qr ON qr.product_id = p.id
        WHERE p.is_active = true
        ORDER BY p.id
      `);
      return ((result as any).rows ?? result) as any[];
    };

    let rows = await queryProducts();
    if (rows.length === 0 && !catalogueInitialized && !executor) {
      await ensureCatalogueInitialized();
      rows = await queryProducts();
    } else if (rows.length > 0) {
      catalogueInitialized = true;
    }

    return rows.map((r) => ({
      id: Number(r.id),
      reference: String(r.reference),
      denomination: String(r.denomination),
      color: String(r.color),
      imageUrl: String(r.image_url),
      isActive: Boolean(r.is_active),
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
      stockBalance: Number(r.stock_balance ?? 0),
      movementCount: Number(r.movement_count ?? 0),
      generatedQrCount: Number(r.generated_qr_count ?? 0),
      usedQrCount: Number(r.used_qr_count ?? 0),
    }));
  } catch (error) {
    console.error('Database query failed in getFinishedProductStock:', error);
    throw new Error('Failed to load finished-product stock balances.', {
      cause: error,
    });
  }
}

export async function getAllProductsWithStock(
  executor?: DbExecutor
): Promise<ProductWithStock[]> {
  return await getFinishedProductStock(executor);
}

export async function getPVCStock(
  executor?: DbExecutor,
  options?: { location?: 'WAREHOUSE' | 'PRODUCTION_LINE' }
): Promise<PvcProductWithStock[]> {
  const runner = resolveExecutor(executor);
  try {
    const queryPvc = async () => {
      const result = await runner.execute(sql`
        SELECT
          p.id,
          p.reference,
          p.denomination,
          p.color,
          p.image_url,
          p.is_active,
          p.created_at,
          p.updated_at,
          COALESCE(sm.total_quantity, 0)::int AS stock_balance,
          COALESCE(sm.warehouse_quantity, 0)::int AS warehouse_balance,
          COALESCE(sm.production_line_quantity, 0)::int AS production_line_balance,
          COALESCE(sm.movement_count, 0)::int AS movement_count,
          COALESCE(sm.warehouse_movement_count, 0)::int AS warehouse_movement_count,
          COALESCE(sm.production_line_movement_count, 0)::int AS production_line_movement_count
        FROM products p
        LEFT JOIN (
          SELECT
            product_id,
            COALESCE(SUM(
              CASE
                WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity
                ELSE 0
              END
            ), 0)::int AS total_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS production_line_quantity,
            COUNT(id)::int AS movement_count,
            COUNT(id) FILTER (
              WHERE stock_location = 'WAREHOUSE'
                 OR (source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER')
            )::int AS warehouse_movement_count,
            COUNT(id) FILTER (WHERE stock_location = 'PRODUCTION_LINE')::int AS production_line_movement_count
          FROM stock_movements
          WHERE stock_category = 'PVC'
          GROUP BY product_id
        ) sm ON sm.product_id = p.id
        WHERE p.is_active = true
        ORDER BY p.id
      `);
      return ((result as any).rows ?? result) as any[];
    };

    let rows = await queryPvc();
    if (rows.length === 0 && !catalogueInitialized && !executor) {
      await ensureCatalogueInitialized();
      rows = await queryPvc();
    } else if (rows.length > 0) {
      catalogueInitialized = true;
    }
    return rows.map((r) => {
      const denomination = String(r.denomination);
      const parsed = parseProductDriveAndSide(denomination);
      const warehouseStockBalance = Number(r.warehouse_balance ?? 0);
      const productionLineStockBalance = Number(
        r.production_line_balance ?? 0
      );
      const totalStockBalance = Number(r.stock_balance ?? 0);
      const effectiveBalance =
        options?.location === 'WAREHOUSE'
          ? warehouseStockBalance
          : options?.location === 'PRODUCTION_LINE'
          ? productionLineStockBalance
          : totalStockBalance;
      const effectiveMovementCount =
        options?.location === 'WAREHOUSE'
          ? Number(r.warehouse_movement_count ?? 0)
          : options?.location === 'PRODUCTION_LINE'
          ? Number(r.production_line_movement_count ?? 0)
          : Number(r.movement_count ?? 0);

      return {
        id: Number(r.id),
        reference: String(r.reference),
        denomination,
        color: String(r.color),
        imageUrl: String(r.image_url),
        isActive: Boolean(r.is_active),
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        stockCategory: 'PVC',
        driveConfig: parsed.driveConfig,
        side: parsed.side,
        compatiblePlasticPartCode: parsed.compatiblePlasticPartCode,
        stockBalance: effectiveBalance,
        warehouseStockBalance,
        productionLineStockBalance,
        ...(options?.location ? { stockLocation: options.location } : {}),
        movementCount: effectiveMovementCount,
      };
    });
  } catch (error) {
    console.error('Database query failed in getPVCStock:', error);
    throw new Error('Failed to load PVC stock balances.', {
      cause: error,
    });
  }
}

export async function getPlasticPartStock(
  executor?: DbExecutor,
  options?: { location?: 'WAREHOUSE' | 'PRODUCTION_LINE' }
): Promise<PlasticPartWithStock[]> {
  const runner = resolveExecutor(executor);
  try {
    const queryPlasticParts = async () => {
      const result = await runner.execute(sql`
        SELECT
          pp.id,
          pp.code,
          pp.name,
          pp.drive_config,
          pp.side,
          pp.is_active,
          pp.created_at,
          COALESCE(sm.total_quantity, 0)::int AS stock_balance,
          COALESCE(sm.warehouse_quantity, 0)::int AS warehouse_balance,
          COALESCE(sm.production_line_quantity, 0)::int AS production_line_balance,
          COALESCE(sm.movement_count, 0)::int AS movement_count,
          COALESCE(sm.warehouse_movement_count, 0)::int AS warehouse_movement_count,
          COALESCE(sm.production_line_movement_count, 0)::int AS production_line_movement_count
        FROM plastic_parts pp
        LEFT JOIN (
          SELECT
            plastic_part_id,
            COALESCE(SUM(
              CASE
                WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity
                ELSE 0
              END
            ), 0)::int AS total_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS production_line_quantity,
            COUNT(id)::int AS movement_count,
            COUNT(id) FILTER (
              WHERE stock_location = 'WAREHOUSE'
                 OR (source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER')
            )::int AS warehouse_movement_count,
            COUNT(id) FILTER (WHERE stock_location = 'PRODUCTION_LINE')::int AS production_line_movement_count
          FROM stock_movements
          WHERE stock_category = 'PLASTIC_PART'
          GROUP BY plastic_part_id
        ) sm ON sm.plastic_part_id = pp.id
        WHERE pp.is_active = true
        ORDER BY pp.id
      `);
      return ((result as any).rows ?? result) as any[];
    };

    let rows = await queryPlasticParts();
    if (rows.length === 0 && !plasticPartsInitialized && !executor) {
      await ensurePlasticPartsSeeded();
      rows = await queryPlasticParts();
    } else if (rows.length > 0) {
      plasticPartsInitialized = true;
    }
    return rows.map((r) => {
      const warehouseStockBalance = Number(r.warehouse_balance ?? 0);
      const productionLineStockBalance = Number(
        r.production_line_balance ?? 0
      );
      const totalStockBalance = Number(r.stock_balance ?? 0);
      const effectiveBalance =
        options?.location === 'WAREHOUSE'
          ? warehouseStockBalance
          : options?.location === 'PRODUCTION_LINE'
          ? productionLineStockBalance
          : totalStockBalance;
      const effectiveMovementCount =
        options?.location === 'WAREHOUSE'
          ? Number(r.warehouse_movement_count ?? 0)
          : options?.location === 'PRODUCTION_LINE'
          ? Number(r.production_line_movement_count ?? 0)
          : Number(r.movement_count ?? 0);

      return {
        id: Number(r.id),
        code: String(r.code),
        name: String(r.name),
        driveConfig: String(r.drive_config) as DriveConfig,
        side: String(r.side) as VehicleSide,
        isActive: Boolean(r.is_active),
        createdAt: new Date(r.created_at).toISOString(),
        stockCategory: 'PLASTIC_PART',
        stockBalance: effectiveBalance,
        warehouseStockBalance,
        productionLineStockBalance,
        ...(options?.location ? { stockLocation: options.location } : {}),
        movementCount: effectiveMovementCount,
      };
    });
  } catch (error) {
    console.error('Database query failed in getPlasticPartStock:', error);
    throw new Error('Failed to load Plastic Part stock balances.', {
      cause: error,
    });
  }
}

export async function findProductByReference(
  rawReference: string,
  executor?: DbExecutor
): Promise<ProductWithStock | null> {
  const runner = resolveExecutor(executor);
  try {
    const normalizedRef = normalizeReference(rawReference);
    if (!normalizedRef) return null;

    const queryOne = async () => {
      const res = await runner.execute(sql`
        SELECT
          p.id,
          p.reference,
          p.denomination,
          p.color,
          p.image_url,
          p.is_active,
          p.created_at,
          p.updated_at,
          COALESCE(sm.total_quantity, 0)::int AS stock_balance,
          COALESCE(sm.movement_count, 0)::int AS movement_count
        FROM products p
        LEFT JOIN (
          SELECT
            product_id,
            SUM(quantity)::int AS total_quantity,
            COUNT(id)::int AS movement_count
          FROM stock_movements
          WHERE stock_category = 'FINISHED_PRODUCT'
          GROUP BY product_id
        ) sm ON sm.product_id = p.id
        WHERE p.reference = ${normalizedRef}
        LIMIT 1
      `);
      return ((res as any).rows ?? res) as any[];
    };

    let rows = await queryOne();
    if (rows.length === 0 && !catalogueInitialized && !executor && !defaultTestExecutor) {
      await ensureCatalogueInitialized();
      rows = await queryOne();
    }

    if (rows.length === 0 || !rows[0].is_active) {
      return null;
    }

    const r = rows[0];
    return {
      id: Number(r.id),
      reference: String(r.reference),
      denomination: String(r.denomination),
      color: String(r.color),
      imageUrl: String(r.image_url),
      isActive: Boolean(r.is_active),
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
      stockBalance: Number(r.stock_balance ?? 0),
      movementCount: Number(r.movement_count ?? 0),
    };
  } catch (error) {
    console.error('Database query failed in findProductByReference:', error);
    throw new Error('Failed to verify product reference in database.', {
      cause: error,
    });
  }
}

function buildCleanSerialNumber(productId: number, sequenceNum: number): string {
  const pid = String(productId).padStart(2, '0');
  const seq = String(sequenceNum).padStart(3, '0');
  return `SN-${pid}-${seq}`;
}

function getNextSequenceForProduct(
  productId: number,
  existingSerials: string[]
): number {
  const pid = String(productId).padStart(2, '0');
  const prefix = `SN-${pid}-`;
  let maxSeq = 0;
  for (const sn of existingSerials) {
    if (sn.startsWith(prefix)) {
      const tail = sn.slice(prefix.length);
      const match = tail.match(/^(\d+)/);
      if (match) {
        const parsed = parseInt(match[1], 10);
        if (!Number.isNaN(parsed) && parsed > maxSeq) {
          maxSeq = parsed;
        }
      }
    }
  }
  return maxSeq + 1;
}

export async function generateUniqueQrCodesForProduct(
  params: {
    productId: number;
    count: number;
  },
  executor?: DbExecutor
): Promise<QrCodeRecord[]> {
  const labelCount = Number(params.count);
  if (!Number.isInteger(labelCount) || labelCount < 1 || labelCount > 200) {
    throw new DomainOperationError(
      'Label count must be an integer between 1 and 200.',
      400,
      'INVALID_LABEL_COUNT'
    );
  }

  const targetProductId = Number(params.productId);
  if (!Number.isInteger(targetProductId) || targetProductId <= 0) {
    throw new DomainOperationError(
      'Selected product does not exist or is inactive.',
      404,
      'PRODUCT_NOT_FOUND'
    );
  }

  try {
    return await withTransaction(executor, async (tx) => {
      // Lock product row FOR UPDATE to serialize concurrent QR serial generation for this product
      const lockedProdRes = await tx.execute(sql`
        SELECT id, reference, denomination, color, image_url, is_active
        FROM products
        WHERE id = ${targetProductId}
        FOR UPDATE
      `);
      const prodRows = ((lockedProdRes as any).rows ?? lockedProdRes) as any[];

      if (prodRows.length === 0 || !prodRows[0].is_active) {
        throw new DomainOperationError(
          'Selected product does not exist or is inactive.',
          404,
          'PRODUCT_NOT_FOUND'
        );
      }

      const prod = {
        id: Number(prodRows[0].id),
        reference: String(prodRows[0].reference),
        denomination: String(prodRows[0].denomination),
        color: String(prodRows[0].color),
        imageUrl: String(prodRows[0].image_url),
      };
      const existingRows = await tx
        .select({ serialNumber: qrCodes.serialNumber })
        .from(qrCodes)
        .where(eq(qrCodes.productId, prod.id));

      const existingSerials = existingRows.map((r) => r.serialNumber);
      const existingSet = new Set(existingSerials);
      let nextSeq = getNextSequenceForProduct(prod.id, existingSerials);

      const valuesToInsert: {
        uniqueToken: string;
        productId: number;
        serialNumber: string;
        status: string;
      }[] = [];

      for (let i = 0; i < labelCount; i++) {
        let serialNumber = buildCleanSerialNumber(prod.id, nextSeq);
        while (existingSet.has(serialNumber)) {
          nextSeq++;
          serialNumber = buildCleanSerialNumber(prod.id, nextSeq);
        }
        existingSet.add(serialNumber);
        nextSeq++;

        const uniqueToken = `POMOS|${prod.reference}|${serialNumber}`;
        valuesToInsert.push({
          uniqueToken,
          productId: prod.id,
          serialNumber,
          status: 'GENERATED',
        });
      }

      const inserted = await tx
        .insert(qrCodes)
        .values(valuesToInsert)
        .returning();

      return inserted.map((row) => ({
        id: row.id,
        uniqueToken: row.uniqueToken,
        productId: row.productId,
        reference: prod.reference,
        denomination: prod.denomination,
        color: prod.color,
        imageUrl: prod.imageUrl,
        serialNumber: row.serialNumber,
        status: row.status as QrLifecycleStatus,
        createdAt: row.createdAt.toISOString(),
        usedAt: row.usedAt ? row.usedAt.toISOString() : null,
        voidedAt: row.voidedAt ? row.voidedAt.toISOString() : null,
      }));
    });
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error(
      'Database transaction failed in generateUniqueQrCodesForProduct:',
      error
    );
    throw new Error('Failed to generate QR code labels in database.', {
      cause: error,
    });
  }
}

export async function generateOneQrPerCatalogueProduct(): Promise<
  QrCodeRecord[]
> {
  try {
    await ensureCatalogueInitialized();
    const allProds = await db
      .select()
      .from(products)
      .where(eq(products.isActive, true))
      .orderBy(products.id);

    const createdAll: QrCodeRecord[] = [];
    for (const prod of allProds) {
      const batch = await generateUniqueQrCodesForProduct({
        productId: prod.id,
        count: 1,
      });
      createdAll.push(...batch);
    }
    return createdAll;
  } catch (error) {
    console.error(
      'Database transaction failed in generateOneQrPerCatalogueProduct:',
      error
    );
    throw new Error('Failed to generate QR codes for all catalogue products.', {
      cause: error,
    });
  }
}

export async function listQrCodesFromDb(
  params?: {
    productId?: number;
    status?: string;
    limit?: number;
  },
  executor?: DbExecutor
): Promise<QrCodeRecord[]> {
  const runner = resolveExecutor(executor);
  try {
    if (!catalogueInitialized && !executor && !defaultTestExecutor) {
      await ensureCatalogueInitialized();
    }
    const maxLimit = Math.min(Math.max(params?.limit ?? 100, 1), 300);

    const rows = await runner
      .select({
        id: qrCodes.id,
        uniqueToken: qrCodes.uniqueToken,
        productId: qrCodes.productId,
        reference: products.reference,
        denomination: products.denomination,
        color: products.color,
        imageUrl: products.imageUrl,
        serialNumber: qrCodes.serialNumber,
        status: qrCodes.status,
        createdAt: qrCodes.createdAt,
        usedAt: qrCodes.usedAt,
        voidedAt: qrCodes.voidedAt,
      })
      .from(qrCodes)
      .innerJoin(products, eq(qrCodes.productId, products.id))
      .orderBy(qrCodes.productId, qrCodes.id)
      .limit(maxLimit);

    return rows
      .filter((r) => {
        if (params?.productId && r.productId !== params.productId) return false;
        if (params?.status && r.status !== params.status) return false;
        return true;
      })
      .map((r) => ({
        id: r.id,
        uniqueToken: r.uniqueToken,
        productId: r.productId,
        reference: r.reference,
        denomination: r.denomination,
        color: r.color,
        imageUrl: r.imageUrl,
        serialNumber: r.serialNumber,
        status: r.status as QrLifecycleStatus,
        createdAt: r.createdAt.toISOString(),
        usedAt: r.usedAt ? r.usedAt.toISOString() : null,
        voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
      }));
  } catch (error) {
    console.error('Database query failed in listQrCodesFromDb:', error);
    throw new Error('Failed to load generated QR codes.', { cause: error });
  }
}

export async function voidQrCodeById(
  qrId: number,
  executor?: DbExecutor
): Promise<QrCodeRecord> {
  try {
    return await withTransaction(executor, async (tx) => {
      const existingRows = await tx
        .select()
        .from(qrCodes)
        .where(eq(qrCodes.id, qrId))
        .limit(1);

      if (existingRows.length === 0) {
        throw new DomainOperationError(
          'QR code record not found.',
          404,
          'QR_NOT_FOUND'
        );
      }

      const current = existingRows[0];
      if (current.status === 'USED') {
        throw new DomainOperationError(
          'Cannot void a QR code that has already been USED in production.',
          409,
          'QR_ALREADY_USED'
        );
      }

      const updatedRows = await tx
        .update(qrCodes)
        .set({
          status: 'VOID',
          voidedAt: new Date(),
        })
        .where(eq(qrCodes.id, qrId))
        .returning();

      const updated = updatedRows[0];
      const prodRows = await tx
        .select()
        .from(products)
        .where(eq(products.id, updated.productId))
        .limit(1);
      const prod = prodRows[0];

      return {
        id: updated.id,
        uniqueToken: updated.uniqueToken,
        productId: updated.productId,
        reference: prod.reference,
        denomination: prod.denomination,
        color: prod.color,
        imageUrl: prod.imageUrl,
        serialNumber: updated.serialNumber,
        status: updated.status as QrLifecycleStatus,
        createdAt: updated.createdAt.toISOString(),
        usedAt: updated.usedAt ? updated.usedAt.toISOString() : null,
        voidedAt: updated.voidedAt ? updated.voidedAt.toISOString() : null,
      };
    });
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error('Database transaction failed in voidQrCodeById:', error);
    throw new Error('Failed to void QR code.', { cause: error });
  }
}

/**
 * Single-Scan QR Identification:
 * Looks up the scanned QR token (or serial number) in qr_codes, resolves the product,
 * derives current stock balance, and validates lifecycle status (GENERATED vs USED vs VOID).
 */
export async function identifyScannedQrCode(
  rawQr: string,
  executor?: DbExecutor
): Promise<QrIdentificationResponse> {
  const runner = resolveExecutor(executor);
  const syntaxCheck = validateQrTokenSyntax(rawQr);
  if (!syntaxCheck.valid) {
    return {
      valid: false,
      code:
        syntaxCheck.normalizedToken === '' ? 'EMPTY_QR' : 'INVALID_QR_FORMAT',
      error: syntaxCheck.error || 'Invalid QR code format.',
      quantity: 1,
    };
  }

  const token = syntaxCheck.normalizedToken;

  try {
    const res = await runner.execute(sql`
      SELECT
        q.id AS qr_id,
        q.unique_token AS qr_unique_token,
        q.product_id AS qr_product_id,
        q.serial_number AS qr_serial_number,
        q.status AS qr_status,
        q.created_at AS qr_created_at,
        q.used_at AS qr_used_at,
        q.voided_at AS qr_voided_at,
        p.id AS p_id,
        p.reference AS p_reference,
        p.denomination AS p_denomination,
        p.color AS p_color,
        p.image_url AS p_image_url,
        p.is_active AS p_is_active,
        p.created_at AS p_created_at,
        p.updated_at AS p_updated_at,
        COALESCE(sm.total_quantity, 0)::int AS stock_balance,
        COALESCE(sm.movement_count, 0)::int AS movement_count
      FROM qr_codes q
      INNER JOIN products p ON p.id = q.product_id
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(quantity), 0)::int AS total_quantity,
          COUNT(id)::int AS movement_count
        FROM stock_movements
        WHERE stock_category = 'FINISHED_PRODUCT'
          AND product_id = p.id
      ) sm ON true
      WHERE q.unique_token = ${token} OR q.serial_number = ${token}
      LIMIT 1
    `);

    const matchedRows = ((res as any).rows ?? res) as any[];
    if (matchedRows.length === 0) {
      return {
        valid: false,
        code: 'QR_NOT_FOUND',
        error: `QR code "${token}" is not registered in POMOS. Generate a valid product label in QR Code Generator.`,
        quantity: 1,
      };
    }

    const r = matchedRows[0];
    const prod = {
      id: Number(r.p_id),
      reference: String(r.p_reference),
      denomination: String(r.p_denomination),
      color: String(r.p_color),
      imageUrl: String(r.p_image_url),
      isActive: Boolean(r.p_is_active),
      createdAt: new Date(r.p_created_at),
      updatedAt: new Date(r.p_updated_at),
    };
    const qr = {
      id: Number(r.qr_id),
      uniqueToken: String(r.qr_unique_token),
      productId: Number(r.qr_product_id),
      serialNumber: String(r.qr_serial_number),
      status: String(r.qr_status),
      createdAt: new Date(r.qr_created_at),
      usedAt: r.qr_used_at ? new Date(r.qr_used_at) : null,
      voidedAt: r.qr_voided_at ? new Date(r.qr_voided_at) : null,
    };

    const productWithStock: ProductWithStock = {
      id: prod.id,
      reference: prod.reference,
      denomination: prod.denomination,
      color: prod.color,
      imageUrl: prod.imageUrl,
      isActive: prod.isActive,
      createdAt: prod.createdAt.toISOString(),
      updatedAt: prod.updatedAt.toISOString(),
      stockBalance: Number(r.stock_balance ?? 0),
      movementCount: Number(r.movement_count ?? 0),
    };

    const qrRecord: QrCodeRecord = {
      id: qr.id,
      uniqueToken: qr.uniqueToken,
      productId: qr.productId,
      reference: prod.reference,
      denomination: prod.denomination,
      color: prod.color,
      imageUrl: prod.imageUrl,
      serialNumber: qr.serialNumber,
      status: qr.status as QrLifecycleStatus,
      createdAt: qr.createdAt.toISOString(),
      usedAt: qr.usedAt ? qr.usedAt.toISOString() : null,
      voidedAt: qr.voidedAt ? qr.voidedAt.toISOString() : null,
    };

    if (!prod.isActive) {
      return {
        valid: false,
        code: 'PRODUCT_INACTIVE',
        error: `Product ${prod.reference} is currently inactive.`,
        qrRecord,
        product: productWithStock,
        quantity: 1,
      };
    }

    if (qr.status === 'VOID') {
      return {
        valid: false,
        code: 'QR_VOIDED',
        error: `QR code ${qr.serialNumber} is marked VOID and cannot be registered into production.`,
        qrRecord,
        product: productWithStock,
        quantity: 1,
      };
    }

    if (qr.status === 'USED') {
      return {
        valid: false,
        code: 'QR_ALREADY_USED',
        error: `Duplicate scan blocked: QR code ${qr.serialNumber} (${prod.reference}) has already been used.`,
        qrRecord,
        product: productWithStock,
        quantity: 1,
      };
    }

    return {
      valid: true,
      code: 'VALID_UNUSED',
      qrRecord,
      product: productWithStock,
      quantity: 1,
    };
  } catch (error) {
    console.error('Database query failed in identifyScannedQrCode:', error);
    throw new Error('Failed to identify QR code in database.', {
      cause: error,
    });
  }
}

/**
 * Atomic 1-QR = 1-PCS Production Registration:
 * Within a single PostgreSQL transaction:
 * 1. Verifies idempotency key.
 * 2. Verifies QR exists and status === 'GENERATED'.
 * 3. Verifies associated product exists and is active.
 * 4. Marks QR status = 'USED' and sets used_at = now().
 * 5. Creates production_entries record with quantity = 1 and qr_code_id.
 * 6. Creates PRODUCTION_IN stock_movements record with quantity = 1.
 * 7. Computes updated derived stock balance.
 */
export async function approveQrProductionAtomically(
  params: {
    qrToken: string;
    idempotencyKey: string;
    operatorId: string | null;
    simulateFailure?: boolean;
  },
  executor?: DbExecutor
): Promise<ApproveQrProductionResponse> {
  const syntaxCheck = validateQrTokenSyntax(params.qrToken);
  if (!syntaxCheck.valid) {
    throw new DomainOperationError(
      syntaxCheck.error || 'Invalid QR code.',
      400,
      'INVALID_QR_FORMAT'
    );
  }

  const cleanIdempotencyKey = (params.idempotencyKey || '').trim();
  if (!cleanIdempotencyKey || cleanIdempotencyKey.length < 8) {
    throw new DomainOperationError(
      'Missing or invalid idempotency key.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const token = syntaxCheck.normalizedToken;

  try {
    return await withTransaction(executor, async (tx) => {
      // 1. Check idempotency key first so retries or accidental double clicks return the existing transaction
      const existingByIdempotency = await tx
        .select()
        .from(productionEntries)
        .where(eq(productionEntries.idempotencyKey, cleanIdempotencyKey))
        .limit(1);

      if (existingByIdempotency.length > 0) {
        const entry = existingByIdempotency[0];
        const [movRows, prodRows, qrRows, stockRows] = await Promise.all([
          tx
            .select()
            .from(stockMovements)
            .where(
              and(
                eq(stockMovements.referenceTransactionId, entry.id),
                eq(stockMovements.stockCategory, 'FINISHED_PRODUCT')
              )
            )
            .limit(1),
          tx
            .select()
            .from(products)
            .where(eq(products.id, entry.productId))
            .limit(1),
          entry.qrCodeId
            ? tx
                .select()
                .from(qrCodes)
                .where(eq(qrCodes.id, entry.qrCodeId))
                .limit(1)
            : tx
                .select()
                .from(qrCodes)
                .where(eq(qrCodes.uniqueToken, entry.qrCode))
                .limit(1),
          tx
            .select({
              totalQuantity: sum(stockMovements.quantity),
              movementCount: count(stockMovements.id),
            })
            .from(stockMovements)
            .where(
              and(
                eq(stockMovements.productId, entry.productId),
                eq(stockMovements.stockCategory, 'FINISHED_PRODUCT')
              )
            ),
        ]);

        const prod = prodRows[0];
        const mov = movRows[0];
        const qr = qrRows[0];

        return {
          success: true,
          idempotentReplay: true,
          entry: {
            id: entry.id,
            productId: entry.productId,
            qrCodeId: entry.qrCodeId,
            qrCode: entry.qrCode,
            quantity: entry.quantity,
            status: entry.status,
            createdAt: entry.createdAt.toISOString(),
          },
          movement: {
            id: mov.id,
            productId: mov.productId ?? entry.productId,
            movementType: mov.movementType,
            quantity: mov.quantity,
            referenceTransactionId: mov.referenceTransactionId ?? entry.id,
            createdAt: mov.createdAt.toISOString(),
          },
          qrRecord: {
            id: qr.id,
            uniqueToken: qr.uniqueToken,
            productId: qr.productId,
            reference: prod.reference,
            denomination: prod.denomination,
            color: prod.color,
            imageUrl: prod.imageUrl,
            serialNumber: qr.serialNumber,
            status: qr.status as QrLifecycleStatus,
            createdAt: qr.createdAt.toISOString(),
            usedAt: qr.usedAt ? qr.usedAt.toISOString() : null,
            voidedAt: qr.voidedAt ? qr.voidedAt.toISOString() : null,
          },
          product: {
            id: prod.id,
            reference: prod.reference,
            denomination: prod.denomination,
            color: prod.color,
            imageUrl: prod.imageUrl,
            isActive: prod.isActive,
            createdAt: prod.createdAt.toISOString(),
            updatedAt: prod.updatedAt.toISOString(),
            stockBalance: Number(stockRows[0]?.totalQuantity ?? 0),
            movementCount: Number(stockRows[0]?.movementCount ?? 0),
          },
        };
      }

      // 2. Lookup QR code in qr_codes
      const qrRows = await tx
        .select()
        .from(qrCodes)
        .where(
          or(eq(qrCodes.uniqueToken, token), eq(qrCodes.serialNumber, token))
        )
        .limit(1);

      if (qrRows.length === 0) {
        throw new DomainOperationError(
          `QR code "${token}" is not registered in POMOS.`,
          404,
          'QR_NOT_FOUND'
        );
      }

      const qr = qrRows[0];

      if (qr.status === 'VOID') {
        throw new DomainOperationError(
          `QR code ${qr.serialNumber} is VOID and cannot be registered into production.`,
          400,
          'QR_VOIDED'
        );
      }

      if (qr.status === 'USED') {
        throw new DomainOperationError(
          `Duplicate QR blocked: QR code ${qr.serialNumber} has already been USED.`,
          409,
          'QR_ALREADY_USED'
        );
      }

      // 3. Verify associated product exists and is active
      const prodRows = await tx
        .select()
        .from(products)
        .where(eq(products.id, qr.productId))
        .limit(1);

      if (prodRows.length === 0 || !prodRows[0].isActive) {
        throw new DomainOperationError(
          'Associated product does not exist or is inactive.',
          404,
          'PRODUCT_INACTIVE'
        );
      }
      const prod = prodRows[0];

      // 4. Mark QR as USED
      const updatedQrRows = await tx
        .update(qrCodes)
        .set({
          status: 'USED',
          usedAt: new Date(),
        })
        .where(eq(qrCodes.id, qr.id))
        .returning();
      const updatedQr = updatedQrRows[0];

      // 5. Create production_entries record with fixed quantity = 1 PCS
      const insertedEntries = await tx
        .insert(productionEntries)
        .values({
          productId: prod.id,
          qrCodeId: updatedQr.id,
          qrCode: updatedQr.uniqueToken,
          idempotencyKey: cleanIdempotencyKey,
          quantity: 1,
          operatorId: params.operatorId,
          status: 'APPROVED',
          qrMetadata: JSON.stringify({
            serialNumber: updatedQr.serialNumber,
            reference: prod.reference,
          }),
        })
        .returning();

      const newEntry = insertedEntries[0];

      // Optional mid-transaction failure simulation for atomic rollback testing
      if (params.simulateFailure) {
        throw new DomainOperationError(
          'Simulated database failure triggered. Transaction rolled back atomically; QR remains GENERATED and stock was not modified.',
          503,
          'SIMULATED_DB_FAILURE'
        );
      }

      // 6. Create corresponding PRODUCTION_IN stock movement (+1 PCS)
      const insertedMovements = await tx
        .insert(stockMovements)
        .values({
          stockCategory: 'FINISHED_PRODUCT',
          stockLocation: 'FINISHED_GOODS',
          productId: prod.id,
          movementType: 'PRODUCTION_IN',
          quantity: 1,
          referenceTransactionId: newEntry.id,
          createdBy: params.operatorId,
        })
        .returning();

      const newMovement = insertedMovements[0];

      // 7. Compute updated derived stock balance
      const stockRows = await tx
        .select({
          totalQuantity: sum(stockMovements.quantity),
          movementCount: count(stockMovements.id),
        })
        .from(stockMovements)
        .where(
          and(
            eq(stockMovements.productId, prod.id),
            eq(stockMovements.stockCategory, 'FINISHED_PRODUCT')
          )
        );

      return {
        success: true,
        idempotentReplay: false,
        entry: {
          id: newEntry.id,
          productId: newEntry.productId,
          qrCodeId: newEntry.qrCodeId,
          qrCode: newEntry.qrCode,
          quantity: newEntry.quantity,
          status: newEntry.status,
          createdAt: newEntry.createdAt.toISOString(),
        },
        movement: {
          id: newMovement.id,
          productId: newMovement.productId ?? prod.id,
          movementType: newMovement.movementType,
          quantity: newMovement.quantity,
          referenceTransactionId:
            newMovement.referenceTransactionId ?? newEntry.id,
          createdAt: newMovement.createdAt.toISOString(),
        },
        qrRecord: {
          id: updatedQr.id,
          uniqueToken: updatedQr.uniqueToken,
          productId: updatedQr.productId,
          reference: prod.reference,
          denomination: prod.denomination,
          color: prod.color,
          imageUrl: prod.imageUrl,
          serialNumber: updatedQr.serialNumber,
          status: updatedQr.status as QrLifecycleStatus,
          createdAt: updatedQr.createdAt.toISOString(),
          usedAt: updatedQr.usedAt ? updatedQr.usedAt.toISOString() : null,
          voidedAt: updatedQr.voidedAt
            ? updatedQr.voidedAt.toISOString()
            : null,
        },
        product: {
          id: prod.id,
          reference: prod.reference,
          denomination: prod.denomination,
          color: prod.color,
          imageUrl: prod.imageUrl,
          isActive: prod.isActive,
          createdAt: prod.createdAt.toISOString(),
          updatedAt: prod.updatedAt.toISOString(),
          stockBalance: Number(stockRows[0]?.totalQuantity ?? 0),
          movementCount: Number(stockRows[0]?.movementCount ?? 0),
        },
      };
    });
  } catch (error: any) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    if (error?.code === '23505') {
      throw new DomainOperationError(
        'Duplicate QR registration rejected by database unique constraint.',
        409,
        'QR_ALREADY_USED'
      );
    }
    console.error(
      'Database transaction failed in approveQrProductionAtomically:',
      error
    );
    throw new Error(
      'Production transaction failed and was rolled back. QR remains GENERATED and stock is unchanged.',
      { cause: error }
    );
  }
}

export async function getRecentProductionEntries(
  limitCount = 500,
  executor?: DbExecutor
): Promise<ProductionEntryRecord[]> {
  const runner = resolveExecutor(executor);
  try {
    const rows = await runner
      .select({
        id: productionEntries.id,
        productId: productionEntries.productId,
        qrCodeId: productionEntries.qrCodeId,
        reference: products.reference,
        denomination: products.denomination,
        color: products.color,
        imageUrl: products.imageUrl,
        qrCode: productionEntries.qrCode,
        idempotencyKey: productionEntries.idempotencyKey,
        quantity: productionEntries.quantity,
        operatorId: productionEntries.operatorId,
        status: productionEntries.status,
        qrMetadata: productionEntries.qrMetadata,
        createdAt: productionEntries.createdAt,
        movementId: stockMovements.id,
        movementType: stockMovements.movementType,
      })
      .from(productionEntries)
      .innerJoin(products, eq(productionEntries.productId, products.id))
      .innerJoin(
        stockMovements,
        and(
          eq(stockMovements.referenceTransactionId, productionEntries.id),
          eq(stockMovements.stockCategory, 'FINISHED_PRODUCT')
        )
      )
      .orderBy(desc(productionEntries.createdAt), desc(productionEntries.id))
      .limit(limitCount);

    return rows.map((r) => {
      let serialNumber: string | null = null;
      let operatorFaceA: string | null = null;
      let operatorFaceB: string | null = null;
      if (r.qrMetadata) {
        try {
          const parsed = JSON.parse(r.qrMetadata);
          serialNumber = parsed.serialNumber || null;
          operatorFaceA = parsed.operatorFaceA || null;
          operatorFaceB = parsed.operatorFaceB || null;
        } catch {
          serialNumber = null;
        }
      }
      if (!operatorFaceA && r.operatorId && r.operatorId.includes('FACE A:')) {
        const matchA = r.operatorId.match(/FACE A:\s*([^·|]+)/i);
        const matchB = r.operatorId.match(/FACE B:\s*([^·|]+)/i);
        if (matchA) operatorFaceA = matchA[1].trim();
        if (matchB) operatorFaceB = matchB[1].trim();
      }
      if (!serialNumber && r.qrCode.startsWith('POMOS|')) {
        const parts = r.qrCode.split('|');
        if (parts.length >= 3) serialNumber = parts[2];
      }

      return {
        id: r.id,
        productId: r.productId,
        qrCodeId: r.qrCodeId,
        reference: r.reference,
        denomination: r.denomination,
        color: r.color,
        imageUrl: r.imageUrl,
        qrCode: r.qrCode,
        serialNumber,
        idempotencyKey: r.idempotencyKey,
        quantity: r.quantity,
        operatorId: r.operatorId,
        operatorFaceA,
        operatorFaceB,
        status: r.status,
        createdAt: r.createdAt.toISOString(),
        movementId: r.movementId,
        movementType: r.movementType,
      };
    });
  } catch (error) {
    console.error('Database query failed in getRecentProductionEntries:', error);
    throw new Error('Failed to load movement history.', { cause: error });
  }
}

export function splitQuantityIntoPackageSizes(quantity: number): number[] {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new DomainOperationError(
      'Package quantity must be a positive integer.',
      400,
      'INVALID_QUANTITY'
    );
  }
  const sizes: number[] = [];
  let remaining = qty;
  while (remaining > 0) {
    const pkg = Math.min(100, remaining);
    sizes.push(pkg);
    remaining -= pkg;
  }
  return sizes;
}

function buildIncomingBatchCode(params: {
  receiptId: number;
  deliveryDate: string;
  packageIndex: number;
}): string {
  const datePart = params.deliveryDate.replace(/-/g, '').slice(2, 8);
  const receiptPart = String(params.receiptId).padStart(4, '0');
  const pkgPart = String(params.packageIndex).padStart(2, '0');
  const randPart = randomBytes(2).toString('hex').toUpperCase();
  return `INC-${datePart}-${receiptPart}-${pkgPart}-${randPart}`;
}

function mapIncomingBatchRow(row: any): IncomingMaterialBatchRecord {
  const batchCode = String(row.batchCode ?? row.batch_code);
  const createdAtRaw = row.createdAt ?? row.created_at;
  return {
    id: Number(row.id),
    batchCode,
    qrPayload: batchCode,
    receiptId: Number(row.receiptId ?? row.receipt_id),
    materialCategory: String(
      row.materialCategory ?? row.material_category
    ) as IncomingMaterialCategory,
    productId:
      row.productId != null
        ? Number(row.productId)
        : row.product_id != null
        ? Number(row.product_id)
        : null,
    plasticPartId:
      row.plasticPartId != null
        ? Number(row.plasticPartId)
        : row.plastic_part_id != null
        ? Number(row.plastic_part_id)
        : null,
    referenceCode: String(row.referenceCode ?? row.reference_code),
    referenceName: String(row.referenceName ?? row.reference_name),
    packageIndex: Number(row.packageIndex ?? row.package_index),
    totalPackages: Number(row.totalPackages ?? row.total_packages),
    packageQuantity: Number(row.packageQuantity ?? row.package_quantity),
    deliveryDate: String(row.deliveryDate ?? row.delivery_date).slice(0, 10),
    createdAt: new Date(createdAtRaw).toISOString(),
  };
}

async function createIncomingBatchesTx(
  tx: DbTransaction,
  params: {
    receiptId: number;
    materialCategory: IncomingMaterialCategory;
    productId: number | null;
    plasticPartId: number | null;
    referenceCode: string;
    referenceName: string;
    quantity: number;
    deliveryDate: string;
  }
): Promise<IncomingMaterialBatchRecord[]> {
  const packageSizes = splitQuantityIntoPackageSizes(params.quantity);
  const totalPackages = packageSizes.length;
  const values = packageSizes.map((pkgQty, idx) => {
    const packageIndex = idx + 1;
    const batchCode = buildIncomingBatchCode({
      receiptId: params.receiptId,
      deliveryDate: params.deliveryDate,
      packageIndex,
    });
    return {
      batchCode,
      receiptId: params.receiptId,
      materialCategory: params.materialCategory,
      productId: params.productId,
      plasticPartId: params.plasticPartId,
      referenceCode: params.referenceCode,
      referenceName: params.referenceName,
      packageIndex,
      totalPackages,
      packageQuantity: pkgQty,
      deliveryDate: params.deliveryDate,
    };
  });

  const inserted = await tx
    .insert(incomingMaterialBatches)
    .values(values)
    .returning();

  return inserted.map(mapIncomingBatchRow);
}

async function fetchBatchesByReceiptIds(
  runner: DbExecutor,
  receiptIds: number[]
): Promise<Map<number, IncomingMaterialBatchRecord[]>> {
  const grouped = new Map<number, IncomingMaterialBatchRecord[]>();
  if (receiptIds.length === 0) return grouped;

  const rows = await runner
    .select()
    .from(incomingMaterialBatches)
    .where(inArray(incomingMaterialBatches.receiptId, receiptIds))
    .orderBy(
      asc(incomingMaterialBatches.receiptId),
      asc(incomingMaterialBatches.packageIndex)
    );

  for (const row of rows) {
    const mapped = mapIncomingBatchRow(row);
    const list = grouped.get(mapped.receiptId) ?? [];
    list.push(mapped);
    grouped.set(mapped.receiptId, list);
  }
  return grouped;
}

export async function registerMaterialReceipt(
  params: {
    materialCategory: IncomingMaterialCategory;
    productId?: number | null;
    plasticPartId?: number | null;
    reference?: string | null;
    quantity: number;
    deliveryDate: string;
    supplier?: string | null;
    notes?: string | null;
    idempotencyKey: string;
    user: AuthenticatedDomainActor;
  },
  executor?: DbExecutor
): Promise<MaterialReceiptRecord> {
  const managerEmail = assertManagerRole(params.user);

  const cleanIdempotencyKey = assertSafeBoundedText(
    String(params.idempotencyKey || '').trim(),
    'Idempotency key',
    160,
    'INVALID_IDEMPOTENCY_KEY'
  );
  if (!cleanIdempotencyKey) {
    throw new DomainOperationError(
      'Idempotency key is required for incoming material receipts.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const category = String(
    params.materialCategory || ''
  ).trim() as IncomingMaterialCategory;
  if (category !== 'PVC' && category !== 'PLASTIC_PART') {
    throw new DomainOperationError(
      'Invalid material category. Must be PVC or PLASTIC_PART.',
      400,
      'INVALID_MATERIAL_CATEGORY'
    );
  }

  const qty = Number(params.quantity);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
    throw new DomainOperationError(
      'Receipt quantity must be a positive integer.',
      400,
      'INVALID_QUANTITY'
    );
  }

  const validDeliveryDate = validateIsoDeliveryDate(params.deliveryDate);
  const cleanSupplier =
    params.supplier && String(params.supplier).trim().length > 0
      ? assertSafeBoundedText(String(params.supplier).trim(), 'Supplier', 200)
      : null;
  const cleanNotes =
    params.notes && String(params.notes).trim().length > 0
      ? assertSafeBoundedText(String(params.notes).trim(), 'Notes', 500)
      : null;

  const packageSizes = splitQuantityIntoPackageSizes(qty);
  const totalPackages = packageSizes.length;
  const datePart = validDeliveryDate.replace(/-/g, '').slice(2, 8);
  const pkgSpecsJson = JSON.stringify(
    packageSizes.map((pkgQty, idx) => ({
      idx: idx + 1,
      qty: pkgQty,
      rand_hex: randomBytes(2).toString('hex').toUpperCase(),
    }))
  );

  try {
    return await withTransaction(executor, async (tx) => {
      if (category === 'PVC') {
        if (params.plasticPartId != null) {
          throw new DomainOperationError(
            'PVC receipt cannot reference a Plastic Part ID.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const pid =
          params.productId != null ? Number(params.productId) : undefined;
        const normRef = params.reference
          ? normalizeReference(params.reference)
          : '';

        if ((pid === undefined || Number.isNaN(pid) || pid <= 0) && !normRef) {
          throw new DomainOperationError(
            'A valid PVC product ID or reference is required.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 1: Lock target product row FOR UPDATE
        const lockedProdRes =
          pid !== undefined && pid > 0
            ? await tx.execute(sql`
                SELECT id, reference, denomination, color, is_active
                FROM products
                WHERE id = ${pid}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, reference, denomination, color, is_active
                FROM products
                WHERE reference = ${normRef}
                FOR UPDATE
              `);

        const prodRows = ((lockedProdRes as any).rows ??
          lockedProdRes) as any[];
        if (prodRows.length === 0 || !prodRows[0].is_active) {
          throw new DomainOperationError(
            'Selected PVC reference does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const prodId = Number(prodRows[0].id);
        const prodRef = String(prodRows[0].reference);
        const prodDenom = String(prodRows[0].denomination);
        if (normRef && prodRef !== normRef) {
          throw new DomainOperationError(
            `PVC product ID ${prodId} does not match reference "${normRef}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 2 (post-lock fresh snapshot): check idempotency + compute pre-balance + atomically insert receipt, movement, and packages
        const execRes = await tx.execute(sql`
          WITH
            post_existing AS (
              SELECT id, idempotency_key, material_category, product_id, plastic_part_id,
                     reference_code, quantity, delivery_date, supplier, notes, created_by, created_at
              FROM material_receipts
              WHERE idempotency_key = ${cleanIdempotencyKey}
              LIMIT 1
            ),
            pre_bal AS (
              SELECT COALESCE(SUM(
                CASE
                  WHEN stock_location = 'WAREHOUSE' THEN quantity
                  WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                  ELSE 0
                END
              ), 0)::int AS balance
              FROM stock_movements
              WHERE stock_category = 'PVC' AND product_id = ${prodId}
            ),
            ins_receipt AS (
              INSERT INTO material_receipts (
                idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, delivery_date, supplier, notes, created_by
              )
              SELECT
                ${cleanIdempotencyKey}, 'PVC', ${prodId}, NULL,
                ${prodRef}, ${qty}, ${validDeliveryDate}::date, ${cleanSupplier}, ${cleanNotes}, ${managerEmail}
              WHERE NOT EXISTS (SELECT 1 FROM post_existing)
              RETURNING id, idempotency_key, material_category, product_id, plastic_part_id,
                        reference_code, quantity, delivery_date, supplier, notes, created_by, created_at
            ),
            ins_movement AS (
              INSERT INTO stock_movements (
                stock_category, stock_location, product_id, plastic_part_id,
                movement_type, quantity, reference_transaction_id, receipt_id,
                wrapping_id, adjustment_id, reason, created_by
              )
              SELECT
                'PVC', 'WAREHOUSE', ${prodId}, NULL,
                'PVC_RECEIPT', ${qty}, NULL, ins_receipt.id,
                NULL, NULL, NULL, ${managerEmail}
              FROM ins_receipt
              RETURNING id
            ),
            ins_batches AS (
              INSERT INTO incoming_material_batches (
                batch_code, receipt_id, material_category, product_id, plastic_part_id,
                reference_code, reference_name, package_index, total_packages,
                package_quantity, delivery_date
              )
              SELECT
                'INC-' || ${datePart} || '-' || LPAD(ins_receipt.id::text, 4, '0') || '-' || LPAD(pkg.idx::text, 2, '0') || '-' || pkg.rand_hex,
                ins_receipt.id,
                'PVC',
                ${prodId},
                NULL,
                ${prodRef},
                ${prodDenom},
                pkg.idx,
                ${totalPackages},
                pkg.qty,
                ${validDeliveryDate}::date
              FROM ins_receipt
              CROSS JOIN jsonb_to_recordset(${pkgSpecsJson}::jsonb) AS pkg(idx int, qty int, rand_hex text)
              RETURNING id, batch_code, receipt_id, material_category, product_id, plastic_part_id,
                        reference_code, reference_name, package_index, total_packages,
                        package_quantity, delivery_date, created_at
            )
          SELECT
            (SELECT row_to_json(post_existing) FROM post_existing) AS existing_row,
            (SELECT balance FROM pre_bal) AS pre_balance,
            (SELECT row_to_json(ins_receipt) FROM ins_receipt) AS new_receipt,
            (SELECT id FROM ins_movement LIMIT 1) AS new_movement_id,
            COALESCE((SELECT json_agg(ins_batches ORDER BY package_index ASC) FROM ins_batches), '[]'::json) AS new_batches
        `);

        const row = (((execRes as any).rows ?? execRes) as any[])[0];

        if (row.existing_row) {
          const ex = row.existing_row;
          const existingDate = String(ex.delivery_date).slice(0, 10);
          const existingSupplier = ex.supplier ?? null;
          const existingNotes = ex.notes ?? null;
          const isSamePayload =
            String(ex.material_category) === 'PVC' &&
            Number(ex.product_id) === prodId &&
            ex.plastic_part_id === null &&
            Number(ex.quantity) === qty &&
            existingDate === validDeliveryDate &&
            existingSupplier === cleanSupplier &&
            existingNotes === cleanNotes;

          if (!isSamePayload) {
            throw new DomainOperationError(
              `Duplicate material receipt idempotency key "${cleanIdempotencyKey}" with different payload.`,
              409,
              'DUPLICATE_IDEMPOTENCY_KEY'
            );
          }

          const replayMetaRes = await tx.execute(sql`
            SELECT
              (SELECT id FROM stock_movements WHERE receipt_id = ${Number(ex.id)} LIMIT 1) AS movement_id,
              COALESCE((
                SELECT json_agg(b ORDER BY b.package_index ASC)
                FROM incoming_material_batches b
                WHERE b.receipt_id = ${Number(ex.id)}
              ), '[]'::json) AS packages
          `);
          const replayMeta = (((replayMetaRes as any).rows ?? replayMetaRes) as any[])[0] ?? {};
          const updatedWarehouseBalance = Number(row.pre_balance ?? 0);
          const rawPkgs = Array.isArray(replayMeta.packages) ? replayMeta.packages : [];
          const packages = rawPkgs.map(mapIncomingBatchRow);

          return {
            id: Number(ex.id),
            idempotentReplay: true,
            idempotencyKey: String(ex.idempotency_key),
            materialCategory: 'PVC',
            productId: prodId,
            plasticPartId: null,
            referenceCode: prodRef,
            referenceName: prodDenom,
            quantity: Number(ex.quantity),
            deliveryDate: existingDate,
            supplier: existingSupplier,
            notes: existingNotes,
            stockLocation: 'WAREHOUSE',
            createdBy: String(ex.created_by),
            createdAt: new Date(ex.created_at).toISOString(),
            movementId: Number(replayMeta.movement_id ?? 0),
            updatedStockBalance: updatedWarehouseBalance,
            updatedWarehouseBalance,
            packageCount: packages.length,
            packages,
          };
        }

        const newReceipt = row.new_receipt;
        const rawBatches = Array.isArray(row.new_batches) ? row.new_batches : [];
        const packages = rawBatches.map(mapIncomingBatchRow);
        const updatedWarehouseBalance = Number(row.pre_balance ?? 0) + qty;

        return {
          id: Number(newReceipt.id),
          idempotentReplay: false,
          idempotencyKey: String(newReceipt.idempotency_key),
          materialCategory: 'PVC',
          productId: prodId,
          plasticPartId: null,
          referenceCode: prodRef,
          referenceName: prodDenom,
          quantity: Number(newReceipt.quantity),
          deliveryDate: String(newReceipt.delivery_date).slice(0, 10),
          supplier: newReceipt.supplier ?? null,
          notes: newReceipt.notes ?? null,
          stockLocation: 'WAREHOUSE',
          createdBy: String(newReceipt.created_by),
          createdAt: new Date(newReceipt.created_at).toISOString(),
          movementId: Number(row.new_movement_id ?? 0),
          updatedStockBalance: updatedWarehouseBalance,
          updatedWarehouseBalance,
          packageCount: packages.length,
          packages,
        };
      } else {
        if (params.productId != null) {
          throw new DomainOperationError(
            'Plastic Part receipt cannot reference a PVC product ID.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const ppId =
          params.plasticPartId != null
            ? Number(params.plasticPartId)
            : undefined;
        const normCode = params.reference
          ? String(params.reference).trim().toUpperCase()
          : '';

        if (
          (ppId === undefined || Number.isNaN(ppId) || ppId <= 0) &&
          !normCode
        ) {
          throw new DomainOperationError(
            'A valid Plastic Part ID or code is required.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 1: Lock target plastic_parts row FOR UPDATE
        const lockedPartRes =
          ppId !== undefined && ppId > 0
            ? await tx.execute(sql`
                SELECT id, code, name, drive_config, side, is_active
                FROM plastic_parts
                WHERE id = ${ppId}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, code, name, drive_config, side, is_active
                FROM plastic_parts
                WHERE code = ${normCode}
                FOR UPDATE
              `);

        const partRows = ((lockedPartRes as any).rows ??
          lockedPartRes) as any[];
        if (partRows.length === 0 || !partRows[0].is_active) {
          throw new DomainOperationError(
            'Selected Plastic Part variant does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const partId = Number(partRows[0].id);
        const partCode = String(partRows[0].code);
        const partName = String(partRows[0].name);
        if (normCode && partCode !== normCode) {
          throw new DomainOperationError(
            `Plastic Part ID ${partId} does not match code "${normCode}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 2 (post-lock fresh snapshot): check idempotency + compute pre-balance + atomically insert receipt, movement, and packages
        const execRes = await tx.execute(sql`
          WITH
            post_existing AS (
              SELECT id, idempotency_key, material_category, product_id, plastic_part_id,
                     reference_code, quantity, delivery_date, supplier, notes, created_by, created_at
              FROM material_receipts
              WHERE idempotency_key = ${cleanIdempotencyKey}
              LIMIT 1
            ),
            pre_bal AS (
              SELECT COALESCE(SUM(
                CASE
                  WHEN stock_location = 'WAREHOUSE' THEN quantity
                  WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                  ELSE 0
                END
              ), 0)::int AS balance
              FROM stock_movements
              WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${partId}
            ),
            ins_receipt AS (
              INSERT INTO material_receipts (
                idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, delivery_date, supplier, notes, created_by
              )
              SELECT
                ${cleanIdempotencyKey}, 'PLASTIC_PART', NULL, ${partId},
                ${partCode}, ${qty}, ${validDeliveryDate}::date, ${cleanSupplier}, ${cleanNotes}, ${managerEmail}
              WHERE NOT EXISTS (SELECT 1 FROM post_existing)
              RETURNING id, idempotency_key, material_category, product_id, plastic_part_id,
                        reference_code, quantity, delivery_date, supplier, notes, created_by, created_at
            ),
            ins_movement AS (
              INSERT INTO stock_movements (
                stock_category, stock_location, product_id, plastic_part_id,
                movement_type, quantity, reference_transaction_id, receipt_id,
                wrapping_id, adjustment_id, reason, created_by
              )
              SELECT
                'PLASTIC_PART', 'WAREHOUSE', NULL, ${partId},
                'PLASTIC_PART_RECEIPT', ${qty}, NULL, ins_receipt.id,
                NULL, NULL, NULL, ${managerEmail}
              FROM ins_receipt
              RETURNING id
            ),
            ins_batches AS (
              INSERT INTO incoming_material_batches (
                batch_code, receipt_id, material_category, product_id, plastic_part_id,
                reference_code, reference_name, package_index, total_packages,
                package_quantity, delivery_date
              )
              SELECT
                'INC-' || ${datePart} || '-' || LPAD(ins_receipt.id::text, 4, '0') || '-' || LPAD(pkg.idx::text, 2, '0') || '-' || pkg.rand_hex,
                ins_receipt.id,
                'PLASTIC_PART',
                NULL,
                ${partId},
                ${partCode},
                ${partName},
                pkg.idx,
                ${totalPackages},
                pkg.qty,
                ${validDeliveryDate}::date
              FROM ins_receipt
              CROSS JOIN jsonb_to_recordset(${pkgSpecsJson}::jsonb) AS pkg(idx int, qty int, rand_hex text)
              RETURNING id, batch_code, receipt_id, material_category, product_id, plastic_part_id,
                        reference_code, reference_name, package_index, total_packages,
                        package_quantity, delivery_date, created_at
            )
          SELECT
            (SELECT row_to_json(post_existing) FROM post_existing) AS existing_row,
            (SELECT balance FROM pre_bal) AS pre_balance,
            (SELECT row_to_json(ins_receipt) FROM ins_receipt) AS new_receipt,
            (SELECT id FROM ins_movement LIMIT 1) AS new_movement_id,
            COALESCE((SELECT json_agg(ins_batches ORDER BY package_index ASC) FROM ins_batches), '[]'::json) AS new_batches
        `);

        const row = (((execRes as any).rows ?? execRes) as any[])[0];

        if (row.existing_row) {
          const ex = row.existing_row;
          const existingDate = String(ex.delivery_date).slice(0, 10);
          const existingSupplier = ex.supplier ?? null;
          const existingNotes = ex.notes ?? null;
          const isSamePayload =
            String(ex.material_category) === 'PLASTIC_PART' &&
            ex.product_id === null &&
            Number(ex.plastic_part_id) === partId &&
            Number(ex.quantity) === qty &&
            existingDate === validDeliveryDate &&
            existingSupplier === cleanSupplier &&
            existingNotes === cleanNotes;

          if (!isSamePayload) {
            throw new DomainOperationError(
              `Duplicate material receipt idempotency key "${cleanIdempotencyKey}" with different payload.`,
              409,
              'DUPLICATE_IDEMPOTENCY_KEY'
            );
          }

          const replayMetaRes = await tx.execute(sql`
            SELECT
              (SELECT id FROM stock_movements WHERE receipt_id = ${Number(ex.id)} LIMIT 1) AS movement_id,
              COALESCE((
                SELECT json_agg(b ORDER BY b.package_index ASC)
                FROM incoming_material_batches b
                WHERE b.receipt_id = ${Number(ex.id)}
              ), '[]'::json) AS packages
          `);
          const replayMeta = (((replayMetaRes as any).rows ?? replayMetaRes) as any[])[0] ?? {};
          const updatedWarehouseBalance = Number(row.pre_balance ?? 0);
          const rawPkgs = Array.isArray(replayMeta.packages) ? replayMeta.packages : [];
          const packages = rawPkgs.map(mapIncomingBatchRow);

          return {
            id: Number(ex.id),
            idempotentReplay: true,
            idempotencyKey: String(ex.idempotency_key),
            materialCategory: 'PLASTIC_PART',
            productId: null,
            plasticPartId: partId,
            referenceCode: partCode,
            referenceName: partName,
            quantity: Number(ex.quantity),
            deliveryDate: existingDate,
            supplier: existingSupplier,
            notes: existingNotes,
            stockLocation: 'WAREHOUSE',
            createdBy: String(ex.created_by),
            createdAt: new Date(ex.created_at).toISOString(),
            movementId: Number(replayMeta.movement_id ?? 0),
            updatedStockBalance: updatedWarehouseBalance,
            updatedWarehouseBalance,
            packageCount: packages.length,
            packages,
          };
        }

        const newReceipt = row.new_receipt;
        const rawBatches = Array.isArray(row.new_batches) ? row.new_batches : [];
        const packages = rawBatches.map(mapIncomingBatchRow);
        const updatedWarehouseBalance = Number(row.pre_balance ?? 0) + qty;

        return {
          id: Number(newReceipt.id),
          idempotentReplay: false,
          idempotencyKey: String(newReceipt.idempotency_key),
          materialCategory: 'PLASTIC_PART',
          productId: null,
          plasticPartId: partId,
          referenceCode: partCode,
          referenceName: partName,
          quantity: Number(newReceipt.quantity),
          deliveryDate: String(newReceipt.delivery_date).slice(0, 10),
          supplier: newReceipt.supplier ?? null,
          notes: newReceipt.notes ?? null,
          stockLocation: 'WAREHOUSE',
          createdBy: String(newReceipt.created_by),
          createdAt: new Date(newReceipt.created_at).toISOString(),
          movementId: Number(row.new_movement_id ?? 0),
          updatedStockBalance: updatedWarehouseBalance,
          updatedWarehouseBalance,
          packageCount: packages.length,
          packages,
        };
      }
    });
  } catch (error: any) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    const pgCode = error?.cause?.code || error?.code;
    const pgConstraint = String(
      error?.cause?.constraint || error?.constraint || ''
    );
    if (
      pgCode === '23505' &&
      pgConstraint === 'material_receipts_idempotency_key_unique'
    ) {
      throw new DomainOperationError(
        `Duplicate material receipt idempotency key "${cleanIdempotencyKey}".`,
        409,
        'DUPLICATE_IDEMPOTENCY_KEY'
      );
    }
    console.error(
      'Database transaction failed in registerMaterialReceipt:',
      error
    );
    throw new Error('Failed to register incoming material receipt.', {
      cause: error,
    });
  }
}

export async function registerMaterialReceiptBatch(
  params: {
    items: BatchReceiptLineItemInput[];
    deliveryDate: string;
    supplier?: string | null;
    notes?: string | null;
    idempotencyKey: string;
    user: AuthenticatedDomainActor;
  },
  executor?: DbExecutor
): Promise<{
  receipts: MaterialReceiptRecord[];
  packages: IncomingMaterialBatchRecord[];
  totalQuantity: number;
  idempotentReplay: boolean;
}> {
  const managerEmail = assertManagerRole(params.user);

  const cleanBatchKey = String(params.idempotencyKey || '').trim();
  if (!cleanBatchKey) {
    throw new DomainOperationError(
      'Idempotency key is required for multi-item material receipts.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new DomainOperationError(
      'Select at least one material reference to receive.',
      400,
      'EMPTY_RECEIPT_BATCH'
    );
  }

  if (params.items.length > 50) {
    throw new DomainOperationError(
      'Cannot receive more than 50 line items in a single batch receipt.',
      400,
      'BATCH_LIMIT_EXCEEDED'
    );
  }

  const validDeliveryDate = validateIsoDeliveryDate(params.deliveryDate);
  const cleanSupplier =
    params.supplier && String(params.supplier).trim().length > 0
      ? String(params.supplier).trim()
      : null;
  const cleanNotes =
    params.notes && String(params.notes).trim().length > 0
      ? String(params.notes).trim()
      : null;

  // Single-item batch delegates directly to the 2-query single receipt path
  if (params.items.length === 1) {
    const item = params.items[0];
    const receipt = await registerMaterialReceipt(
      {
        materialCategory: item.materialCategory,
        productId: item.productId ?? null,
        plasticPartId: item.plasticPartId ?? null,
        reference: item.reference ?? null,
        quantity: item.quantity,
        deliveryDate: validDeliveryDate,
        supplier: cleanSupplier,
        notes: cleanNotes,
        idempotencyKey: `${cleanBatchKey}__0`,
        user: params.user,
      },
      executor
    );
    return {
      receipts: [receipt],
      packages: receipt.packages ?? [],
      totalQuantity: receipt.quantity,
      idempotentReplay: Boolean(receipt.idempotentReplay),
    };
  }

  // Upfront validation of every item before entering transaction
  const normalizedItems = params.items.map((item, idx) => {
    const category = String(
      item.materialCategory || ''
    ).trim() as IncomingMaterialCategory;
    if (category !== 'PVC' && category !== 'PLASTIC_PART') {
      throw new DomainOperationError(
        'Invalid material category. Must be PVC or PLASTIC_PART.',
        400,
        'INVALID_MATERIAL_CATEGORY'
      );
    }
    const qty = Number(item.quantity);
    if (!Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
      throw new DomainOperationError(
        'Receipt quantity must be a positive integer.',
        400,
        'INVALID_QUANTITY'
      );
    }
    if (category === 'PVC') {
      if (item.plasticPartId != null) {
        throw new DomainOperationError(
          'PVC receipt cannot reference a Plastic Part ID.',
          400,
          'INVALID_MATERIAL_REFERENCE'
        );
      }
      const pid =
        item.productId != null ? Number(item.productId) : undefined;
      const normRef = item.reference ? normalizeReference(item.reference) : '';
      if ((pid === undefined || Number.isNaN(pid) || pid <= 0) && !normRef) {
        throw new DomainOperationError(
          'A valid PVC product ID or reference is required.',
          400,
          'INVALID_MATERIAL_REFERENCE'
        );
      }
      return {
        idx,
        category,
        pid: pid && pid > 0 ? pid : null,
        ppId: null as number | null,
        normRef,
        normCode: '',
        qty,
        idempotencyKey: `${cleanBatchKey}__${idx}`,
      };
    } else {
      if (item.productId != null) {
        throw new DomainOperationError(
          'Plastic Part receipt cannot reference a PVC product ID.',
          400,
          'INVALID_MATERIAL_REFERENCE'
        );
      }
      const ppId =
        item.plasticPartId != null ? Number(item.plasticPartId) : undefined;
      const normCode = item.reference
        ? String(item.reference).trim().toUpperCase()
        : '';
      if ((ppId === undefined || Number.isNaN(ppId) || ppId <= 0) && !normCode) {
        throw new DomainOperationError(
          'A valid Plastic Part ID or code is required.',
          400,
          'INVALID_MATERIAL_REFERENCE'
        );
      }
      return {
        idx,
        category,
        pid: null as number | null,
        ppId: ppId && ppId > 0 ? ppId : null,
        normRef: '',
        normCode,
        qty,
        idempotencyKey: `${cleanBatchKey}__${idx}`,
      };
    }
  });

  const prodLookupJson = JSON.stringify(
    normalizedItems
      .filter((x) => x.category === 'PVC')
      .map((x) => ({ id: x.pid, ref: x.normRef || null }))
  );
  const ppLookupJson = JSON.stringify(
    normalizedItems
      .filter((x) => x.category === 'PLASTIC_PART')
      .map((x) => ({ id: x.ppId, code: x.normCode || null }))
  );
  const batchKeysJson = JSON.stringify(
    normalizedItems.map((x) => ({ key: x.idempotencyKey }))
  );

  return await withTransaction(executor, async (tx) => {
    // Query 1: Lock ALL referenced products and plastic_parts in strict global ascending ID order
    const lockRes = await tx.execute(sql`
      WITH
        p_req AS (
          SELECT id, ref FROM jsonb_to_recordset(${prodLookupJson}::jsonb) AS r(id int, ref text)
        ),
        pp_req AS (
          SELECT id, code FROM jsonb_to_recordset(${ppLookupJson}::jsonb) AS r(id int, code text)
        ),
        locked_prods AS MATERIALIZED (
          SELECT id, reference, denomination, color, is_active
          FROM products
          WHERE id IN (SELECT id FROM p_req WHERE id IS NOT NULL)
             OR reference IN (SELECT ref FROM p_req WHERE ref IS NOT NULL)
          ORDER BY id ASC
          FOR UPDATE
        ),
        locked_pps AS MATERIALIZED (
          SELECT id, code, name, drive_config, side, is_active
          FROM plastic_parts
          WHERE id IN (SELECT id FROM pp_req WHERE id IS NOT NULL)
             OR code IN (SELECT code FROM pp_req WHERE code IS NOT NULL)
          ORDER BY id ASC
          FOR UPDATE
        )
      SELECT
        COALESCE((SELECT json_agg(locked_prods) FROM locked_prods), '[]'::json) AS prods,
        COALESCE((SELECT json_agg(locked_pps) FROM locked_pps), '[]'::json) AS pps
    `);
    const lockRow = (((lockRes as any).rows ?? lockRes) as any[])[0] ?? {};
    const lockedProds: any[] = Array.isArray(lockRow.prods) ? lockRow.prods : [];
    const lockedPps: any[] = Array.isArray(lockRow.pps) ? lockRow.pps : [];

    const prodById = new Map<number, any>(lockedProds.map((p) => [Number(p.id), p]));
    const prodByRef = new Map<string, any>(
      lockedProds.map((p) => [String(p.reference), p])
    );
    const ppById = new Map<number, any>(lockedPps.map((p) => [Number(p.id), p]));
    const ppByCode = new Map<string, any>(lockedPps.map((p) => [String(p.code), p]));

    const resolvedItems = normalizedItems.map((item) => {
      if (item.category === 'PVC') {
        const prod = item.pid
          ? prodById.get(item.pid)
          : prodByRef.get(item.normRef);
        if (!prod || !prod.is_active) {
          throw new DomainOperationError(
            'Selected PVC reference does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }
        const prodId = Number(prod.id);
        const prodRef = String(prod.reference);
        const prodDenom = String(prod.denomination);
        if (item.normRef && prodRef !== item.normRef) {
          throw new DomainOperationError(
            `PVC product ID ${prodId} does not match reference "${item.normRef}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }
        return {
          ...item,
          productId: prodId,
          plasticPartId: null as number | null,
          referenceCode: prodRef,
          referenceName: prodDenom,
        };
      } else {
        const pp = item.ppId ? ppById.get(item.ppId) : ppByCode.get(item.normCode);
        if (!pp || !pp.is_active) {
          throw new DomainOperationError(
            'Selected Plastic Part variant does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }
        const partId = Number(pp.id);
        const partCode = String(pp.code);
        const partName = String(pp.name);
        if (item.normCode && partCode !== item.normCode) {
          throw new DomainOperationError(
            `Plastic Part ID ${partId} does not match code "${item.normCode}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }
        return {
          ...item,
          productId: null as number | null,
          plasticPartId: partId,
          referenceCode: partCode,
          referenceName: partName,
        };
      }
    });

    const uniqueProdIdsJson = JSON.stringify(
      Array.from(
        new Set(
          resolvedItems
            .map((r) => r.productId)
            .filter((x): x is number => x !== null)
        )
      ).map((id) => ({ id }))
    );
    const uniquePpIdsJson = JSON.stringify(
      Array.from(
        new Set(
          resolvedItems
            .map((r) => r.plasticPartId)
            .filter((x): x is number => x !== null)
        )
      ).map((id) => ({ id }))
    );

    // Query 2 (post-lock fresh snapshot): check existing batch idempotency keys + fetch current warehouse balances
    const stateRes = await tx.execute(sql`
      WITH
        req_keys AS (
          SELECT key FROM jsonb_to_recordset(${batchKeysJson}::jsonb) AS r(key text)
        ),
        existing_cnt AS (
          SELECT COUNT(*)::int AS cnt
          FROM material_receipts
          WHERE idempotency_key IN (SELECT key FROM req_keys)
        ),
        pvc_bals AS (
          SELECT
            product_id AS id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS balance
          FROM stock_movements
          WHERE stock_category = 'PVC'
            AND product_id IN (
              SELECT id FROM jsonb_to_recordset(${uniqueProdIdsJson}::jsonb) AS p(id int)
            )
          GROUP BY product_id
        ),
        pp_bals AS (
          SELECT
            plastic_part_id AS id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS balance
          FROM stock_movements
          WHERE stock_category = 'PLASTIC_PART'
            AND plastic_part_id IN (
              SELECT id FROM jsonb_to_recordset(${uniquePpIdsJson}::jsonb) AS p(id int)
            )
          GROUP BY plastic_part_id
        )
      SELECT
        (SELECT cnt FROM existing_cnt) AS existing_count,
        COALESCE((SELECT json_agg(pvc_bals) FROM pvc_bals), '[]'::json) AS pvc_balances,
        COALESCE((SELECT json_agg(pp_bals) FROM pp_bals), '[]'::json) AS pp_balances
    `);

    const stateRow = (((stateRes as any).rows ?? stateRes) as any[])[0] ?? {};

    // If any idempotency key already exists, fall back cleanly to per-item replay/conflict verification
    if (Number(stateRow.existing_count ?? 0) > 0) {
      const receipts: MaterialReceiptRecord[] = [];
      const packages: IncomingMaterialBatchRecord[] = [];
      let totalQuantity = 0;
      let allReplay = true;
      for (let idx = 0; idx < params.items.length; idx++) {
        const item = params.items[idx];
        const receipt = await registerMaterialReceipt(
          {
            materialCategory: item.materialCategory,
            productId: item.productId ?? null,
            plasticPartId: item.plasticPartId ?? null,
            reference: item.reference ?? null,
            quantity: item.quantity,
            deliveryDate: validDeliveryDate,
            supplier: cleanSupplier,
            notes: cleanNotes,
            idempotencyKey: `${cleanBatchKey}__${idx}`,
            user: params.user,
          },
          tx
        );
        receipts.push(receipt);
        if (receipt.packages && receipt.packages.length > 0) {
          packages.push(...receipt.packages);
        }
        totalQuantity += receipt.quantity;
        if (!receipt.idempotentReplay) allReplay = false;
      }
      return { receipts, packages, totalQuantity, idempotentReplay: allReplay };
    }

    const datePart = validDeliveryDate.replace(/-/g, '').slice(2, 8);
    const bulkReceiptSpecs = resolvedItems.map((r) => ({
      item_idx: r.idx,
      idempotency_key: r.idempotencyKey,
      material_category: r.category,
      product_id: r.productId,
      plastic_part_id: r.plasticPartId,
      reference_code: r.referenceCode,
      reference_name: r.referenceName,
      quantity: r.qty,
      movement_type:
        r.category === 'PVC' ? 'PVC_RECEIPT' : 'PLASTIC_PART_RECEIPT',
    }));

    const bulkPkgSpecs: Array<{
      idempotency_key: string;
      package_index: number;
      total_packages: number;
      package_quantity: number;
      rand_hex: string;
      reference_name: string;
    }> = [];
    for (const r of resolvedItems) {
      const sizes = splitQuantityIntoPackageSizes(r.qty);
      for (let pIdx = 0; pIdx < sizes.length; pIdx++) {
        bulkPkgSpecs.push({
          idempotency_key: r.idempotencyKey,
          package_index: pIdx + 1,
          total_packages: sizes.length,
          package_quantity: sizes[pIdx],
          rand_hex: randomBytes(2).toString('hex').toUpperCase(),
          reference_name: r.referenceName,
        });
      }
    }

    const bulkReceiptsJson = JSON.stringify(bulkReceiptSpecs);
    const bulkPkgsJson = JSON.stringify(bulkPkgSpecs);

    // Query 3: Single bulk atomic CTE inserting ALL receipts, ALL stock_movements, and ALL incoming_material_batches
    const bulkRes = await tx.execute(sql`
      WITH
        spec AS (
          SELECT * FROM jsonb_to_recordset(${bulkReceiptsJson}::jsonb) AS s(
            item_idx int,
            idempotency_key text,
            material_category text,
            product_id int,
            plastic_part_id int,
            reference_code text,
            reference_name text,
            quantity int,
            movement_type text
          )
        ),
        ins_receipts AS (
          INSERT INTO material_receipts (
            idempotency_key, material_category, product_id, plastic_part_id,
            reference_code, quantity, delivery_date, supplier, notes, created_by
          )
          SELECT
            s.idempotency_key, s.material_category, s.product_id, s.plastic_part_id,
            s.reference_code, s.quantity, ${validDeliveryDate}::date, ${cleanSupplier}, ${cleanNotes}, ${managerEmail}
          FROM spec s
          ORDER BY s.item_idx ASC
          RETURNING id, idempotency_key, material_category, product_id, plastic_part_id,
                    reference_code, quantity, delivery_date, supplier, notes, created_by, created_at
        ),
        ins_movements AS (
          INSERT INTO stock_movements (
            stock_category, stock_location, product_id, plastic_part_id,
            movement_type, quantity, reference_transaction_id, receipt_id,
            wrapping_id, adjustment_id, reason, created_by
          )
          SELECT
            ir.material_category,
            'WAREHOUSE',
            ir.product_id,
            ir.plastic_part_id,
            CASE WHEN ir.material_category = 'PVC' THEN 'PVC_RECEIPT' ELSE 'PLASTIC_PART_RECEIPT' END,
            ir.quantity,
            NULL,
            ir.id,
            NULL,
            NULL,
            NULL,
            ${managerEmail}
          FROM ins_receipts ir
          RETURNING id, receipt_id
        ),
        pkg_spec AS (
          SELECT * FROM jsonb_to_recordset(${bulkPkgsJson}::jsonb) AS p(
            idempotency_key text,
            package_index int,
            total_packages int,
            package_quantity int,
            rand_hex text,
            reference_name text
          )
        ),
        ins_batches AS (
          INSERT INTO incoming_material_batches (
            batch_code, receipt_id, material_category, product_id, plastic_part_id,
            reference_code, reference_name, package_index, total_packages,
            package_quantity, delivery_date
          )
          SELECT
            'INC-' || ${datePart} || '-' || LPAD(ir.id::text, 4, '0') || '-' || LPAD(ps.package_index::text, 2, '0') || '-' || ps.rand_hex,
            ir.id,
            ir.material_category,
            ir.product_id,
            ir.plastic_part_id,
            ir.reference_code,
            ps.reference_name,
            ps.package_index,
            ps.total_packages,
            ps.package_quantity,
            ${validDeliveryDate}::date
          FROM ins_receipts ir
          INNER JOIN pkg_spec ps ON ps.idempotency_key = ir.idempotency_key
          RETURNING id, batch_code, receipt_id, material_category, product_id, plastic_part_id,
                    reference_code, reference_name, package_index, total_packages,
                    package_quantity, delivery_date, created_at
        )
      SELECT
        COALESCE((SELECT json_agg(ins_receipts ORDER BY id ASC) FROM ins_receipts), '[]'::json) AS receipts,
        COALESCE((SELECT json_agg(ins_movements) FROM ins_movements), '[]'::json) AS movements,
        COALESCE((SELECT json_agg(ins_batches ORDER BY receipt_id ASC, package_index ASC) FROM ins_batches), '[]'::json) AS batches
    `);

    const bulkRow = (((bulkRes as any).rows ?? bulkRes) as any[])[0] ?? {};
    const insertedReceipts: any[] = Array.isArray(bulkRow.receipts)
      ? bulkRow.receipts
      : [];
    const insertedMovements: any[] = Array.isArray(bulkRow.movements)
      ? bulkRow.movements
      : [];
    const insertedBatches: any[] = Array.isArray(bulkRow.batches)
      ? bulkRow.batches
      : [];

    const movementByReceiptId = new Map<number, number>(
      insertedMovements.map((m) => [Number(m.receipt_id), Number(m.id)])
    );
    const batchesByReceiptId = new Map<number, IncomingMaterialBatchRecord[]>();
    const allPackages: IncomingMaterialBatchRecord[] = [];
    for (const rawB of insertedBatches) {
      const mapped = mapIncomingBatchRow(rawB);
      allPackages.push(mapped);
      const list = batchesByReceiptId.get(mapped.receiptId) ?? [];
      list.push(mapped);
      batchesByReceiptId.set(mapped.receiptId, list);
    }

    const pvcRunningBal = new Map<number, number>(
      (Array.isArray(stateRow.pvc_balances) ? stateRow.pvc_balances : []).map(
        (b: any) => [Number(b.id), Number(b.balance ?? 0)]
      )
    );
    const ppRunningBal = new Map<number, number>(
      (Array.isArray(stateRow.pp_balances) ? stateRow.pp_balances : []).map(
        (b: any) => [Number(b.id), Number(b.balance ?? 0)]
      )
    );
    const resolvedByKey = new Map(
      resolvedItems.map((r) => [r.idempotencyKey, r])
    );

    const receipts: MaterialReceiptRecord[] = [];
    let totalQuantity = 0;

    for (const ir of insertedReceipts) {
      const recId = Number(ir.id);
      const key = String(ir.idempotency_key);
      const meta = resolvedByKey.get(key)!;
      const qty = Number(ir.quantity);
      totalQuantity += qty;

      let nextWhseBal = 0;
      if (meta.category === 'PVC' && meta.productId != null) {
        nextWhseBal = (pvcRunningBal.get(meta.productId) ?? 0) + qty;
        pvcRunningBal.set(meta.productId, nextWhseBal);
      } else if (meta.plasticPartId != null) {
        nextWhseBal = (ppRunningBal.get(meta.plasticPartId) ?? 0) + qty;
        ppRunningBal.set(meta.plasticPartId, nextWhseBal);
      }

      const pkgs = batchesByReceiptId.get(recId) ?? [];
      receipts.push({
        id: recId,
        idempotentReplay: false,
        idempotencyKey: key,
        materialCategory: meta.category,
        productId: meta.productId,
        plasticPartId: meta.plasticPartId,
        referenceCode: String(ir.reference_code),
        referenceName: meta.referenceName,
        quantity: qty,
        deliveryDate: String(ir.delivery_date).slice(0, 10),
        supplier: ir.supplier ?? null,
        notes: ir.notes ?? null,
        stockLocation: 'WAREHOUSE',
        createdBy: String(ir.created_by),
        createdAt: new Date(ir.created_at).toISOString(),
        movementId: movementByReceiptId.get(recId) ?? 0,
        updatedStockBalance: nextWhseBal,
        updatedWarehouseBalance: nextWhseBal,
        packageCount: pkgs.length,
        packages: pkgs,
      });
    }

    return {
      receipts,
      packages: allPackages,
      totalQuantity,
      idempotentReplay: false,
    };
  });
}

export async function listMaterialReceipts(
  filters?: {
    materialCategory?: IncomingMaterialCategory;
    productId?: number;
    plasticPartId?: number;
    reference?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
  },
  executor?: DbExecutor
): Promise<MaterialReceiptRecord[]> {
  const runner = resolveExecutor(executor);
  const maxLimit = Math.min(Math.max(Number(filters?.limit) || 200, 1), 1000);

  if (
    filters?.materialCategory &&
    filters.materialCategory !== 'PVC' &&
    filters.materialCategory !== 'PLASTIC_PART'
  ) {
    throw new DomainOperationError(
      'Invalid materialCategory filter. Must be PVC or PLASTIC_PART.',
      400,
      'INVALID_MATERIAL_CATEGORY'
    );
  }

  const refFilter = filters?.reference
    ? String(filters.reference).trim().toUpperCase()
    : '';
  const whereClauses: ReturnType<typeof sql>[] = [];

  if (filters?.materialCategory) {
    whereClauses.push(sql`mr.material_category = ${filters.materialCategory}`);
  }
  if (filters?.productId !== undefined && !Number.isNaN(Number(filters.productId))) {
    whereClauses.push(sql`mr.product_id = ${Number(filters.productId)}`);
  }
  if (
    filters?.plasticPartId !== undefined &&
    !Number.isNaN(Number(filters.plasticPartId))
  ) {
    whereClauses.push(sql`mr.plastic_part_id = ${Number(filters.plasticPartId)}`);
  }
  if (refFilter) {
    whereClauses.push(sql`UPPER(mr.reference_code) = ${refFilter}`);
  }
  if (filters?.fromDate) {
    whereClauses.push(
      sql`mr.delivery_date >= ${filters.fromDate.slice(0, 10)}::date`
    );
  }
  if (filters?.toDate) {
    whereClauses.push(
      sql`mr.delivery_date <= ${filters.toDate.slice(0, 10)}::date`
    );
  }

  const whereSql =
    whereClauses.length > 0
      ? sql`WHERE ${sql.join(whereClauses, sql` AND `)}`
      : sql``;

  try {
    const res = await runner.execute(sql`
      WITH
        filtered_mr AS (
          SELECT
            mr.id,
            mr.idempotency_key,
            mr.material_category,
            mr.product_id,
            mr.plastic_part_id,
            mr.reference_code,
            mr.quantity,
            mr.delivery_date,
            mr.supplier,
            mr.notes,
            mr.created_by,
            mr.created_at
          FROM material_receipts mr
          ${whereSql}
          ORDER BY mr.created_at DESC, mr.id DESC
          LIMIT ${maxLimit}
        ),
        pvc_whse AS (
          SELECT
            product_id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS balance
          FROM stock_movements
          WHERE stock_category = 'PVC'
            AND product_id IN (SELECT DISTINCT product_id FROM filtered_mr WHERE product_id IS NOT NULL)
          GROUP BY product_id
        ),
        pp_whse AS (
          SELECT
            plastic_part_id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS balance
          FROM stock_movements
          WHERE stock_category = 'PLASTIC_PART'
            AND plastic_part_id IN (SELECT DISTINCT plastic_part_id FROM filtered_mr WHERE plastic_part_id IS NOT NULL)
          GROUP BY plastic_part_id
        )
      SELECT
        mr.id,
        mr.idempotency_key,
        mr.material_category,
        mr.product_id,
        mr.plastic_part_id,
        mr.reference_code,
        mr.quantity,
        mr.delivery_date,
        mr.supplier,
        mr.notes,
        mr.created_by,
        mr.created_at,
        COALESCE(p.denomination, pp.name, mr.reference_code) AS reference_name,
        COALESCE(sm.id, 0)::int AS movement_id,
        COALESCE(sm.stock_location, 'WAREHOUSE') AS stock_location,
        CASE
          WHEN mr.material_category = 'PVC' THEN COALESCE(pw.balance, 0)
          ELSE COALESCE(ppw.balance, 0)
        END::int AS current_warehouse_balance,
        COALESCE(b_agg.packages, '[]'::json) AS packages
      FROM filtered_mr mr
      LEFT JOIN products p ON p.id = mr.product_id
      LEFT JOIN plastic_parts pp ON pp.id = mr.plastic_part_id
      LEFT JOIN stock_movements sm ON sm.receipt_id = mr.id
      LEFT JOIN pvc_whse pw ON pw.product_id = mr.product_id
      LEFT JOIN pp_whse ppw ON ppw.plastic_part_id = mr.plastic_part_id
      LEFT JOIN LATERAL (
        SELECT json_agg(b ORDER BY b.package_index ASC) AS packages
        FROM incoming_material_batches b
        WHERE b.receipt_id = mr.id
      ) b_agg ON true
      ORDER BY mr.created_at DESC, mr.id DESC
    `);

    const rows = ((res as any).rows ?? res) as any[];
    return rows.map((r) => {
      const receiptId = Number(r.id);
      const warehouseBal = Number(r.current_warehouse_balance ?? 0);
      const rawPkgs = Array.isArray(r.packages) ? r.packages : [];
      const packages = rawPkgs.map(mapIncomingBatchRow);
      return {
        id: receiptId,
        idempotentReplay: false,
        idempotencyKey: String(r.idempotency_key),
        materialCategory: String(
          r.material_category
        ) as IncomingMaterialCategory,
        productId: r.product_id != null ? Number(r.product_id) : null,
        plasticPartId:
          r.plastic_part_id != null ? Number(r.plastic_part_id) : null,
        referenceCode: String(r.reference_code),
        referenceName: String(r.reference_name),
        quantity: Number(r.quantity),
        deliveryDate: String(r.delivery_date).slice(0, 10),
        supplier: r.supplier != null ? String(r.supplier) : null,
        notes: r.notes != null ? String(r.notes) : null,
        stockLocation: String(
          r.stock_location || 'WAREHOUSE'
        ) as StockLocation,
        createdBy: String(r.created_by),
        createdAt: new Date(r.created_at).toISOString(),
        movementId: Number(r.movement_id),
        updatedStockBalance: warehouseBal,
        updatedWarehouseBalance: warehouseBal,
        packageCount: packages.length,
        packages,
      };
    });
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error('Database query failed in listMaterialReceipts:', error);
    throw new Error('Failed to load incoming material receipts.', {
      cause: error,
    });
  }
}

export async function recordMaterialTransfer(
  params: {
    materialCategory: IncomingMaterialCategory;
    productId?: number | null;
    plasticPartId?: number | null;
    reference?: string | null;
    quantity: number;
    notes?: string | null;
    idempotencyKey: string;
    user: AuthenticatedDomainActor;
  },
  executor?: DbExecutor
): Promise<MaterialTransferRecord> {
  const actorEmail = assertOperatorOrManagerRole(params.user);

  const cleanIdempotencyKey = assertSafeBoundedText(
    String(params.idempotencyKey || '').trim(),
    'Idempotency key',
    160,
    'INVALID_IDEMPOTENCY_KEY'
  );
  if (!cleanIdempotencyKey) {
    throw new DomainOperationError(
      'Idempotency key is required for material transfers.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const category = String(params.materialCategory || '')
    .trim()
    .toUpperCase() as IncomingMaterialCategory;
  if (category !== 'PVC' && category !== 'PLASTIC_PART') {
    throw new DomainOperationError(
      'Invalid material category. Must be PVC or PLASTIC_PART.',
      400,
      'INVALID_MATERIAL_CATEGORY'
    );
  }

  const qty = Number(params.quantity);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
    throw new DomainOperationError(
      'Transfer quantity must be a whole number of at least 1 PCS.',
      400,
      'INVALID_QUANTITY'
    );
  }

  const cleanNotes =
    params.notes !== undefined && params.notes !== null && String(params.notes).trim().length > 0
      ? assertSafeBoundedText(String(params.notes).trim(), 'Notes', 500)
      : null;

  try {
    return await withTransaction(executor, async (tx) => {
      if (category === 'PVC') {
        if (params.plasticPartId != null) {
          throw new DomainOperationError(
            'PVC transfer cannot reference a Plastic Part ID.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const pid =
          params.productId != null ? Number(params.productId) : undefined;
        const normRef = params.reference
          ? normalizeReference(params.reference)
          : '';
        if ((pid === undefined || Number.isNaN(pid) || pid <= 0) && !normRef) {
          throw new DomainOperationError(
            'A valid PVC product ID or reference is required.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 1: Lock target product row FOR UPDATE first so concurrent transfers serialize cleanly
        const lockedProdRes =
          pid !== undefined && pid > 0
            ? await tx.execute(sql`
                SELECT id, reference, denomination, color, is_active
                FROM products
                WHERE id = ${pid}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, reference, denomination, color, is_active
                FROM products
                WHERE reference = ${normRef}
                FOR UPDATE
              `);

        const prodRows = ((lockedProdRes as any).rows ??
          lockedProdRes) as any[];
        if (prodRows.length === 0 || !prodRows[0].is_active) {
          throw new DomainOperationError(
            'Selected PVC reference does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const prodId = Number(prodRows[0].id);
        const prodRef = String(prodRows[0].reference);
        const prodDenom = String(prodRows[0].denomination);
        if (normRef && prodRef !== normRef) {
          throw new DomainOperationError(
            `PVC product ID ${prodId} does not match reference "${normRef}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 2: Post-lock fresh snapshot checking idempotency, computing balances, and
        // conditionally executing the atomic transfer + movement insert in 1 round-trip
        const execRes = await tx.execute(sql`
          WITH
            existing_tr AS (
              SELECT
                id, idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by, created_at
              FROM material_transfers
              WHERE idempotency_key = ${cleanIdempotencyKey}
              FOR UPDATE
            ),
            existing_mov AS (
              SELECT id
              FROM stock_movements
              WHERE transfer_id = (SELECT id FROM existing_tr LIMIT 1)
              LIMIT 1
            ),
            bal AS (
              SELECT
                COALESCE(SUM(
                  CASE
                    WHEN stock_location = 'WAREHOUSE' THEN quantity
                    WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                    ELSE 0
                  END
                ), 0)::int AS warehouse_balance,
                COALESCE(SUM(
                  CASE
                    WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                    ELSE 0
                  END
                ), 0)::int AS production_line_balance
              FROM stock_movements
              WHERE stock_category = 'PVC'
                AND product_id = ${prodId}
            ),
            ins_tr AS (
              INSERT INTO material_transfers (
                idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by
              )
              SELECT
                ${cleanIdempotencyKey}, 'PVC', ${prodId}, NULL,
                ${prodRef}, ${qty}, 'WAREHOUSE', 'PRODUCTION_LINE',
                ${cleanNotes}, ${actorEmail}
              FROM bal
              WHERE NOT EXISTS (SELECT 1 FROM existing_tr)
                AND bal.warehouse_balance >= ${qty}
              RETURNING
                id, idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by, created_at
            ),
            ins_mov AS (
              INSERT INTO stock_movements (
                stock_category, stock_location, source_location, destination_location,
                product_id, plastic_part_id, movement_type, quantity,
                reference_transaction_id, receipt_id, wrapping_id, adjustment_id, transfer_id, reason, created_by
              )
              SELECT
                'PVC', 'PRODUCTION_LINE', 'WAREHOUSE', 'PRODUCTION_LINE',
                ${prodId}, NULL, 'WAREHOUSE_TO_LINE_TRANSFER', ${qty},
                NULL, NULL, NULL, NULL, ins_tr.id, ${cleanNotes}, ${actorEmail}
              FROM ins_tr
              RETURNING id
            )
          SELECT
            (SELECT row_to_json(existing_tr) FROM existing_tr LIMIT 1) AS existing_tr,
            (SELECT id FROM existing_mov LIMIT 1) AS existing_mov_id,
            (SELECT warehouse_balance FROM bal) AS prev_warehouse_balance,
            (SELECT production_line_balance FROM bal) AS prev_line_balance,
            (SELECT row_to_json(ins_tr) FROM ins_tr LIMIT 1) AS ins_tr,
            (SELECT id FROM ins_mov LIMIT 1) AS ins_mov_id
        `);

        const row = (((execRes as any).rows ?? execRes) as any[])[0] ?? {};
        const prevWhse = Number(row.prev_warehouse_balance ?? 0);
        const prevLine = Number(row.prev_line_balance ?? 0);

        if (row.existing_tr) {
          const ex = row.existing_tr;
          const existingNotes = ex.notes ?? null;
          const isSamePayload =
            String(ex.material_category) === 'PVC' &&
            Number(ex.product_id) === prodId &&
            ex.plastic_part_id === null &&
            Number(ex.quantity) === qty &&
            existingNotes === cleanNotes;

          if (!isSamePayload) {
            throw new DomainOperationError(
              `Duplicate material transfer idempotency key "${cleanIdempotencyKey}" with different payload.`,
              409,
              'DUPLICATE_IDEMPOTENCY_KEY'
            );
          }

          return {
            id: Number(ex.id),
            idempotentReplay: true,
            idempotencyKey: String(ex.idempotency_key),
            materialCategory: 'PVC',
            productId: prodId,
            plasticPartId: null,
            referenceCode: prodRef,
            referenceName: prodDenom,
            quantity: Number(ex.quantity),
            sourceLocation: 'WAREHOUSE',
            destinationLocation: 'PRODUCTION_LINE',
            notes: existingNotes,
            createdBy: String(ex.created_by),
            createdAt: new Date(ex.created_at).toISOString(),
            movementId: Number(row.existing_mov_id ?? 0),
            movementType: 'WAREHOUSE_TO_LINE_TRANSFER',
            updatedWarehouseBalance: prevWhse,
            updatedProductionLineBalance: prevLine,
          };
        }

        if (!row.ins_tr) {
          throw new DomainOperationError(
            `Insufficient WAREHOUSE stock for PVC ${prodRef}: available ${prevWhse} PCS, requested ${qty} PCS.`,
            409,
            'INSUFFICIENT_WAREHOUSE_STOCK'
          );
        }

        const newTransfer = row.ins_tr;
        return {
          id: Number(newTransfer.id),
          idempotentReplay: false,
          idempotencyKey: String(newTransfer.idempotency_key),
          materialCategory: 'PVC',
          productId: prodId,
          plasticPartId: null,
          referenceCode: prodRef,
          referenceName: prodDenom,
          quantity: Number(newTransfer.quantity),
          sourceLocation: 'WAREHOUSE',
          destinationLocation: 'PRODUCTION_LINE',
          notes: newTransfer.notes ?? null,
          createdBy: String(newTransfer.created_by),
          createdAt: new Date(newTransfer.created_at).toISOString(),
          movementId: Number(row.ins_mov_id ?? 0),
          movementType: 'WAREHOUSE_TO_LINE_TRANSFER',
          updatedWarehouseBalance: prevWhse - qty,
          updatedProductionLineBalance: prevLine + qty,
        };
      } else {
        if (params.productId != null) {
          throw new DomainOperationError(
            'Plastic Part transfer cannot reference a PVC product ID.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const ppId =
          params.plasticPartId != null
            ? Number(params.plasticPartId)
            : undefined;
        const normCode = params.reference
          ? String(params.reference).trim().toUpperCase()
          : '';
        if (
          (ppId === undefined || Number.isNaN(ppId) || ppId <= 0) &&
          !normCode
        ) {
          throw new DomainOperationError(
            'A valid Plastic Part ID or code is required.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 1: Lock target plastic part row FOR UPDATE first
        const lockedPartRes =
          ppId !== undefined && ppId > 0
            ? await tx.execute(sql`
                SELECT id, code, name, drive_config, side, is_active
                FROM plastic_parts
                WHERE id = ${ppId}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, code, name, drive_config, side, is_active
                FROM plastic_parts
                WHERE code = ${normCode}
                FOR UPDATE
              `);

        const partRows = ((lockedPartRes as any).rows ??
          lockedPartRes) as any[];
        if (partRows.length === 0 || !partRows[0].is_active) {
          throw new DomainOperationError(
            'Selected Plastic Part variant does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const partId = Number(partRows[0].id);
        const partCode = String(partRows[0].code);
        const partName = String(partRows[0].name);
        if (normCode && partCode !== normCode) {
          throw new DomainOperationError(
            `Plastic Part ID ${partId} does not match code "${normCode}".`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        // Query 2: Post-lock fresh snapshot + conditional atomic CTE insert
        const execRes = await tx.execute(sql`
          WITH
            existing_tr AS (
              SELECT
                id, idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by, created_at
              FROM material_transfers
              WHERE idempotency_key = ${cleanIdempotencyKey}
              FOR UPDATE
            ),
            existing_mov AS (
              SELECT id
              FROM stock_movements
              WHERE transfer_id = (SELECT id FROM existing_tr LIMIT 1)
              LIMIT 1
            ),
            bal AS (
              SELECT
                COALESCE(SUM(
                  CASE
                    WHEN stock_location = 'WAREHOUSE' THEN quantity
                    WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                    ELSE 0
                  END
                ), 0)::int AS warehouse_balance,
                COALESCE(SUM(
                  CASE
                    WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                    ELSE 0
                  END
                ), 0)::int AS production_line_balance
              FROM stock_movements
              WHERE stock_category = 'PLASTIC_PART'
                AND plastic_part_id = ${partId}
            ),
            ins_tr AS (
              INSERT INTO material_transfers (
                idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by
              )
              SELECT
                ${cleanIdempotencyKey}, 'PLASTIC_PART', NULL, ${partId},
                ${partCode}, ${qty}, 'WAREHOUSE', 'PRODUCTION_LINE',
                ${cleanNotes}, ${actorEmail}
              FROM bal
              WHERE NOT EXISTS (SELECT 1 FROM existing_tr)
                AND bal.warehouse_balance >= ${qty}
              RETURNING
                id, idempotency_key, material_category, product_id, plastic_part_id,
                reference_code, quantity, source_location, destination_location,
                notes, created_by, created_at
            ),
            ins_mov AS (
              INSERT INTO stock_movements (
                stock_category, stock_location, source_location, destination_location,
                product_id, plastic_part_id, movement_type, quantity,
                reference_transaction_id, receipt_id, wrapping_id, adjustment_id, transfer_id, reason, created_by
              )
              SELECT
                'PLASTIC_PART', 'PRODUCTION_LINE', 'WAREHOUSE', 'PRODUCTION_LINE',
                NULL, ${partId}, 'WAREHOUSE_TO_LINE_TRANSFER', ${qty},
                NULL, NULL, NULL, NULL, ins_tr.id, ${cleanNotes}, ${actorEmail}
              FROM ins_tr
              RETURNING id
            )
          SELECT
            (SELECT row_to_json(existing_tr) FROM existing_tr LIMIT 1) AS existing_tr,
            (SELECT id FROM existing_mov LIMIT 1) AS existing_mov_id,
            (SELECT warehouse_balance FROM bal) AS prev_warehouse_balance,
            (SELECT production_line_balance FROM bal) AS prev_line_balance,
            (SELECT row_to_json(ins_tr) FROM ins_tr LIMIT 1) AS ins_tr,
            (SELECT id FROM ins_mov LIMIT 1) AS ins_mov_id
        `);

        const row = (((execRes as any).rows ?? execRes) as any[])[0] ?? {};
        const prevWhse = Number(row.prev_warehouse_balance ?? 0);
        const prevLine = Number(row.prev_line_balance ?? 0);

        if (row.existing_tr) {
          const ex = row.existing_tr;
          const existingNotes = ex.notes ?? null;
          const isSamePayload =
            String(ex.material_category) === 'PLASTIC_PART' &&
            ex.product_id === null &&
            Number(ex.plastic_part_id) === partId &&
            Number(ex.quantity) === qty &&
            existingNotes === cleanNotes;

          if (!isSamePayload) {
            throw new DomainOperationError(
              `Duplicate material transfer idempotency key "${cleanIdempotencyKey}" with different payload.`,
              409,
              'DUPLICATE_IDEMPOTENCY_KEY'
            );
          }

          return {
            id: Number(ex.id),
            idempotentReplay: true,
            idempotencyKey: String(ex.idempotency_key),
            materialCategory: 'PLASTIC_PART',
            productId: null,
            plasticPartId: partId,
            referenceCode: partCode,
            referenceName: partName,
            quantity: Number(ex.quantity),
            sourceLocation: 'WAREHOUSE',
            destinationLocation: 'PRODUCTION_LINE',
            notes: existingNotes,
            createdBy: String(ex.created_by),
            createdAt: new Date(ex.created_at).toISOString(),
            movementId: Number(row.existing_mov_id ?? 0),
            movementType: 'WAREHOUSE_TO_LINE_TRANSFER',
            updatedWarehouseBalance: prevWhse,
            updatedProductionLineBalance: prevLine,
          };
        }

        if (!row.ins_tr) {
          throw new DomainOperationError(
            `Insufficient WAREHOUSE stock for Plastic Part ${partCode}: available ${prevWhse} PCS, requested ${qty} PCS.`,
            409,
            'INSUFFICIENT_WAREHOUSE_STOCK'
          );
        }

        const newTransfer = row.ins_tr;
        return {
          id: Number(newTransfer.id),
          idempotentReplay: false,
          idempotencyKey: String(newTransfer.idempotency_key),
          materialCategory: 'PLASTIC_PART',
          productId: null,
          plasticPartId: partId,
          referenceCode: partCode,
          referenceName: partName,
          quantity: Number(newTransfer.quantity),
          sourceLocation: 'WAREHOUSE',
          destinationLocation: 'PRODUCTION_LINE',
          notes: newTransfer.notes ?? null,
          createdBy: String(newTransfer.created_by),
          createdAt: new Date(newTransfer.created_at).toISOString(),
          movementId: Number(row.ins_mov_id ?? 0),
          movementType: 'WAREHOUSE_TO_LINE_TRANSFER',
          updatedWarehouseBalance: prevWhse - qty,
          updatedProductionLineBalance: prevLine + qty,
        };
      }
    });
  } catch (error: any) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    const pgCode = error?.cause?.code || error?.code;
    const pgConstraint = String(
      error?.cause?.constraint || error?.constraint || ''
    );
    if (
      pgCode === '23505' &&
      pgConstraint === 'material_transfers_idempotency_key_unique'
    ) {
      throw new DomainOperationError(
        `Duplicate material transfer idempotency key "${cleanIdempotencyKey}".`,
        409,
        'DUPLICATE_IDEMPOTENCY_KEY'
      );
    }
    console.error(
      'Database transaction failed in recordMaterialTransfer:',
      error
    );
    throw new Error('Failed to record material transfer.', {
      cause: error,
    });
  }
}

function mapMaterialTransferRow(r: any): MaterialTransferRecord {
  return {
    id: Number(r.id),
    idempotentReplay: false,
    idempotencyKey: String(r.idempotency_key),
    materialCategory: String(
      r.material_category
    ) as IncomingMaterialCategory,
    productId: r.product_id != null ? Number(r.product_id) : null,
    plasticPartId:
      r.plastic_part_id != null ? Number(r.plastic_part_id) : null,
    referenceCode: String(r.reference_code),
    referenceName: String(r.reference_name),
    quantity: Number(r.quantity),
    sourceLocation: String(r.source_location || 'WAREHOUSE') as StockLocation,
    destinationLocation: String(
      r.destination_location || 'PRODUCTION_LINE'
    ) as StockLocation,
    notes: r.notes != null ? String(r.notes) : null,
    createdBy: String(r.created_by),
    createdAt: new Date(r.created_at).toISOString(),
    movementId: Number(r.movement_id ?? 0),
    movementType: 'WAREHOUSE_TO_LINE_TRANSFER' as const,
    updatedWarehouseBalance: Number(r.current_warehouse_balance ?? 0),
    updatedProductionLineBalance: Number(
      r.current_production_line_balance ?? 0
    ),
  };
}

export async function listMaterialTransfers(
  filters?: {
    materialCategory?: IncomingMaterialCategory;
    productId?: number;
    plasticPartId?: number;
    reference?: string;
    fromDate?: string;
    toDate?: string;
    limit?: number;
  },
  executor?: DbExecutor
): Promise<MaterialTransferRecord[]> {
  const runner = resolveExecutor(executor);
  const maxLimit = Math.min(Math.max(Number(filters?.limit) || 200, 1), 1000);

  if (
    filters?.materialCategory &&
    filters.materialCategory !== 'PVC' &&
    filters.materialCategory !== 'PLASTIC_PART'
  ) {
    throw new DomainOperationError(
      'Invalid materialCategory filter. Must be PVC or PLASTIC_PART.',
      400,
      'INVALID_MATERIAL_CATEGORY'
    );
  }

  const refFilter = filters?.reference
    ? String(filters.reference).trim().toUpperCase()
    : '';
  const whereClauses: ReturnType<typeof sql>[] = [];

  if (filters?.materialCategory) {
    whereClauses.push(sql`mt.material_category = ${filters.materialCategory}`);
  }
  if (filters?.productId !== undefined && !Number.isNaN(Number(filters.productId))) {
    whereClauses.push(sql`mt.product_id = ${Number(filters.productId)}`);
  }
  if (
    filters?.plasticPartId !== undefined &&
    !Number.isNaN(Number(filters.plasticPartId))
  ) {
    whereClauses.push(sql`mt.plastic_part_id = ${Number(filters.plasticPartId)}`);
  }
  if (refFilter) {
    whereClauses.push(
      sql`(POSITION(${refFilter} IN UPPER(mt.reference_code)) > 0 OR POSITION(${refFilter} IN UPPER(COALESCE(p.denomination, pp.name, mt.reference_code))) > 0)`
    );
  }
  if (filters?.fromDate) {
    const rawFrom = filters.fromDate.trim();
    const fromIso =
      rawFrom.length === 10 ? `${rawFrom}T00:00:00.000Z` : rawFrom;
    whereClauses.push(sql`mt.created_at >= ${fromIso}::timestamptz`);
  }
  if (filters?.toDate) {
    const rawTo = filters.toDate.trim();
    const toIso = rawTo.length === 10 ? `${rawTo}T23:59:59.999Z` : rawTo;
    whereClauses.push(sql`mt.created_at <= ${toIso}::timestamptz`);
  }

  const whereSql =
    whereClauses.length > 0
      ? sql`WHERE ${sql.join(whereClauses, sql` AND `)}`
      : sql``;

  try {
    const res = await runner.execute(sql`
      WITH
        filtered_mt AS (
          SELECT
            mt.id,
            mt.idempotency_key,
            mt.material_category,
            mt.product_id,
            mt.plastic_part_id,
            mt.reference_code,
            mt.quantity,
            mt.source_location,
            mt.destination_location,
            mt.notes,
            mt.created_by,
            mt.created_at,
            COALESCE(p.denomination, pp.name, mt.reference_code) AS reference_name
          FROM material_transfers mt
          LEFT JOIN products p ON p.id = mt.product_id
          LEFT JOIN plastic_parts pp ON pp.id = mt.plastic_part_id
          ${whereSql}
          ORDER BY mt.created_at DESC, mt.id DESC
          LIMIT ${maxLimit}
        ),
        pvc_bal AS (
          SELECT
            product_id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_balance,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS line_balance
          FROM stock_movements
          WHERE stock_category = 'PVC'
            AND product_id IN (SELECT DISTINCT product_id FROM filtered_mt WHERE product_id IS NOT NULL)
          GROUP BY product_id
        ),
        pp_bal AS (
          SELECT
            plastic_part_id,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_balance,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS line_balance
          FROM stock_movements
          WHERE stock_category = 'PLASTIC_PART'
            AND plastic_part_id IN (SELECT DISTINCT plastic_part_id FROM filtered_mt WHERE plastic_part_id IS NOT NULL)
          GROUP BY plastic_part_id
        )
      SELECT
        mt.id,
        mt.idempotency_key,
        mt.material_category,
        mt.product_id,
        mt.plastic_part_id,
        mt.reference_code,
        mt.quantity,
        mt.source_location,
        mt.destination_location,
        mt.notes,
        mt.created_by,
        mt.created_at,
        mt.reference_name,
        COALESCE(sm.id, 0)::int AS movement_id,
        CASE
          WHEN mt.material_category = 'PVC' THEN COALESCE(pb.warehouse_balance, 0)
          ELSE COALESCE(ppb.warehouse_balance, 0)
        END::int AS current_warehouse_balance,
        CASE
          WHEN mt.material_category = 'PVC' THEN COALESCE(pb.line_balance, 0)
          ELSE COALESCE(ppb.line_balance, 0)
        END::int AS current_production_line_balance
      FROM filtered_mt mt
      LEFT JOIN stock_movements sm ON sm.transfer_id = mt.id
      LEFT JOIN pvc_bal pb ON pb.product_id = mt.product_id
      LEFT JOIN pp_bal ppb ON ppb.plastic_part_id = mt.plastic_part_id
      ORDER BY mt.created_at DESC, mt.id DESC
    `);

    const rows = ((res as any).rows ?? res) as any[];
    return rows.map(mapMaterialTransferRow);
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error('Database query failed in listMaterialTransfers:', error);
    throw new Error('Failed to load material transfer history.', {
      cause: error,
    });
  }
}

export async function recordWrappingOperation(
  params: {
    productId?: number | null;
    productReference?: string | null;
    plasticPartId?: number | null;
    plasticPartCode?: string | null;
    quantity: number;
    idempotencyKey: string;
    user: AuthenticatedDomainActor;
    simulateFailure?: boolean;
  },
  executor?: DbExecutor
): Promise<WrappingOperationRecord> {
  const actorEmail = assertOperatorOrManagerRole(params.user);

  const cleanIdempotencyKey = String(params.idempotencyKey || '').trim();
  if (!cleanIdempotencyKey) {
    throw new DomainOperationError(
      'Idempotency key is required for wrapping operations.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const qty = Number(params.quantity);
  if (!Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
    throw new DomainOperationError(
      'Wrapping quantity must be a positive integer.',
      400,
      'INVALID_QUANTITY'
    );
  }

  const pid = params.productId != null ? Number(params.productId) : undefined;
  const normProdRef = params.productReference
    ? normalizeReference(params.productReference)
    : '';
  if ((pid === undefined || Number.isNaN(pid) || pid <= 0) && !normProdRef) {
    throw new DomainOperationError(
      'A valid PVC product ID or reference is required for wrapping.',
      400,
      'INVALID_MATERIAL_REFERENCE'
    );
  }

  const ppId =
    params.plasticPartId != null ? Number(params.plasticPartId) : undefined;
  const normPartCode = params.plasticPartCode
    ? String(params.plasticPartCode).trim().toUpperCase()
    : '';
  if (
    (ppId === undefined || Number.isNaN(ppId) || ppId <= 0) &&
    !normPartCode
  ) {
    throw new DomainOperationError(
      'A valid Plastic Part ID or code is required for wrapping.',
      400,
      'INVALID_MATERIAL_REFERENCE'
    );
  }

  try {
    return await withTransaction(executor, async (tx) => {
      // 1. Check existing idempotency key (FOR UPDATE) to support safe idempotent replay vs payload mismatch
      const existingWrapRes = await tx.execute(sql`
        SELECT id, idempotency_key, product_id, plastic_part_id, quantity, created_by, created_at
        FROM wrapping_operations
        WHERE idempotency_key = ${cleanIdempotencyKey}
        FOR UPDATE
      `);
      const existingWrapRows = ((existingWrapRes as any).rows ??
        existingWrapRes) as any[];

      // 2. Load and lock the product row FOR UPDATE
      const lockedProdRes =
        pid !== undefined && pid > 0
          ? await tx.execute(sql`
              SELECT id, reference, denomination, color, is_active
              FROM products
              WHERE id = ${pid}
              FOR UPDATE
            `)
          : await tx.execute(sql`
              SELECT id, reference, denomination, color, is_active
              FROM products
              WHERE reference = ${normProdRef}
              FOR UPDATE
            `);

      const prodRows = ((lockedProdRes as any).rows ?? lockedProdRes) as any[];
      if (prodRows.length === 0 || !prodRows[0].is_active) {
        throw new DomainOperationError(
          'Selected PVC product reference does not exist or is inactive.',
          404,
          'INVALID_MATERIAL_REFERENCE'
        );
      }

      const prod = {
        id: Number(prodRows[0].id),
        reference: String(prodRows[0].reference),
        denomination: String(prodRows[0].denomination),
        color: String(prodRows[0].color),
      };

      // 3. Load and lock the Plastic Part row FOR UPDATE
      const lockedPartRes =
        ppId !== undefined && ppId > 0
          ? await tx.execute(sql`
              SELECT id, code, name, drive_config, side, is_active
              FROM plastic_parts
              WHERE id = ${ppId}
              FOR UPDATE
            `)
          : await tx.execute(sql`
              SELECT id, code, name, drive_config, side, is_active
              FROM plastic_parts
              WHERE code = ${normPartCode}
              FOR UPDATE
            `);

      const partRows = ((lockedPartRes as any).rows ?? lockedPartRes) as any[];
      if (partRows.length === 0 || !partRows[0].is_active) {
        throw new DomainOperationError(
          'Selected Plastic Part variant does not exist or is inactive.',
          404,
          'INVALID_MATERIAL_REFERENCE'
        );
      }

      const part = {
        id: Number(partRows[0].id),
        code: String(partRows[0].code),
        name: String(partRows[0].name),
        driveConfig: String(partRows[0].drive_config) as DriveConfig,
        side: String(partRows[0].side) as VehicleSide,
      };

      // If idempotency key already exists, verify payload matches or reject with 409
      if (existingWrapRows.length > 0) {
        const ex = existingWrapRows[0];
        const isSamePayload =
          Number(ex.product_id) === prod.id &&
          Number(ex.plastic_part_id) === part.id &&
          Number(ex.quantity) === qty;

        if (!isSamePayload) {
          throw new DomainOperationError(
            `Duplicate wrapping operation idempotency key "${cleanIdempotencyKey}" with different payload.`,
            409,
            'DUPLICATE_IDEMPOTENCY_KEY'
          );
        }

        const existingMovs = await tx
          .select()
          .from(stockMovements)
          .where(eq(stockMovements.wrappingId, Number(ex.id)));

        const [pvcBalRes, ppBalRes, fpBalRes] = await Promise.all([
          tx.execute(sql`
            SELECT COALESCE(SUM(quantity), 0)::int AS balance
            FROM stock_movements
            WHERE stock_category = 'PVC' AND product_id = ${prod.id}
          `),
          tx.execute(sql`
            SELECT COALESCE(SUM(quantity), 0)::int AS balance
            FROM stock_movements
            WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${part.id}
          `),
          tx.execute(sql`
            SELECT COALESCE(SUM(quantity), 0)::int AS balance
            FROM stock_movements
            WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prod.id}
          `),
        ]);

        const movements: WrappingMovementSummary[] = existingMovs.map((m) => ({
          id: m.id,
          stockCategory: m.stockCategory as StockCategory,
          productId: m.productId,
          plasticPartId: m.plasticPartId,
          movementType: m.movementType as
            | 'PVC_CONSUMPTION'
            | 'PLASTIC_PART_CONSUMPTION'
            | 'FINISHED_PRODUCT_CREATION',
          quantity: m.quantity,
          wrappingId: Number(ex.id),
          createdAt: m.createdAt.toISOString(),
        }));

        return {
          id: Number(ex.id),
          idempotentReplay: true,
          idempotencyKey: String(ex.idempotency_key),
          productId: prod.id,
          productReference: prod.reference,
          productDenomination: prod.denomination,
          productColor: prod.color,
          plasticPartId: part.id,
          plasticPartCode: part.code,
          plasticPartName: part.name,
          driveConfig: part.driveConfig,
          side: part.side,
          quantity: Number(ex.quantity),
          createdBy: String(ex.created_by),
          createdAt: new Date(ex.created_at).toISOString(),
          movements,
          updatedBalances: {
            pvcStockBalance: Number(
              (((pvcBalRes as any).rows ?? pvcBalRes) as any[])[0]?.balance ?? 0
            ),
            plasticPartStockBalance: Number(
              (((ppBalRes as any).rows ?? ppBalRes) as any[])[0]?.balance ?? 0
            ),
            finishedProductStockBalance: Number(
              (((fpBalRes as any).rows ?? fpBalRes) as any[])[0]?.balance ?? 0
            ),
          },
        };
      }

      // 4. Determine PVC product drive configuration (LHD/RHD) and side (DRIVER/PASSENGER) and validate compatibility
      const prodAttrs = parseProductDriveAndSide(prod.denomination);

      if (prodAttrs.driveConfig !== part.driveConfig) {
        throw new DomainOperationError(
          `Drive configuration mismatch: PVC ${prod.reference} (${prod.denomination}) is ${prodAttrs.driveConfig}, but Plastic Part ${part.code} is ${part.driveConfig}.`,
          400,
          'DRIVE_CONFIG_MISMATCH'
        );
      }

      if (prodAttrs.side !== part.side) {
        throw new DomainOperationError(
          `Side mismatch: PVC ${prod.reference} (${prod.denomination}) is ${prodAttrs.side}, but Plastic Part ${part.code} is ${part.side}.`,
          400,
          'SIDE_MISMATCH'
        );
      }

      // 5. Verify sufficient incoming PVC stock and Plastic Part stock while holding FOR UPDATE locks
      const pvcBalRes = await tx.execute(sql`
        SELECT COALESCE(SUM(quantity), 0)::int AS balance
        FROM stock_movements
        WHERE stock_category = 'PVC' AND product_id = ${prod.id}
      `);
      const currentPvcStock = Number(
        (((pvcBalRes as any).rows ?? pvcBalRes) as any[])[0]?.balance ?? 0
      );

      if (currentPvcStock < qty) {
        throw new DomainOperationError(
          `Insufficient PVC stock for ${prod.reference}: available ${currentPvcStock} PCS, requested ${qty} PCS.`,
          409,
          'INSUFFICIENT_PVC_STOCK'
        );
      }

      const ppBalRes = await tx.execute(sql`
        SELECT COALESCE(SUM(quantity), 0)::int AS balance
        FROM stock_movements
        WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${part.id}
      `);
      const currentPlasticPartStock = Number(
        (((ppBalRes as any).rows ?? ppBalRes) as any[])[0]?.balance ?? 0
      );

      if (currentPlasticPartStock < qty) {
        throw new DomainOperationError(
          `Insufficient Plastic Part stock for ${part.code} (${part.name}): available ${currentPlasticPartStock} PCS, requested ${qty} PCS.`,
          409,
          'INSUFFICIENT_PLASTIC_PART_STOCK'
        );
      }

      // 6. Insert wrapping_operations parent record
      const insertedWraps = await tx
        .insert(wrappingOperations)
        .values({
          idempotencyKey: cleanIdempotencyKey,
          productId: prod.id,
          plasticPartId: part.id,
          quantity: qty,
          createdBy: actorEmail,
        })
        .returning();

      const newWrap = insertedWraps[0];

      // 7a. Movement 1: PVC_CONSUMPTION (-qty)
      const insertedPvcMov = await tx
        .insert(stockMovements)
        .values({
          stockCategory: 'PVC',
          stockLocation: 'WAREHOUSE',
          productId: prod.id,
          plasticPartId: null,
          movementType: 'PVC_CONSUMPTION',
          quantity: -qty,
          referenceTransactionId: null,
          receiptId: null,
          wrappingId: newWrap.id,
          adjustmentId: null,
          reason: null,
          createdBy: actorEmail,
        })
        .returning();

      // 7b. Movement 2: PLASTIC_PART_CONSUMPTION (-qty)
      const insertedPpMov = await tx
        .insert(stockMovements)
        .values({
          stockCategory: 'PLASTIC_PART',
          stockLocation: 'WAREHOUSE',
          productId: null,
          plasticPartId: part.id,
          movementType: 'PLASTIC_PART_CONSUMPTION',
          quantity: -qty,
          referenceTransactionId: null,
          receiptId: null,
          wrappingId: newWrap.id,
          adjustmentId: null,
          reason: null,
          createdBy: actorEmail,
        })
        .returning();

      // Optional mid-transaction failure simulation for atomic rollback testing
      if (params.simulateFailure) {
        throw new DomainOperationError(
          'Simulated wrapping database failure triggered. Wrapping operation and all stock movements rolled back atomically.',
          503,
          'SIMULATED_WRAPPING_FAILURE'
        );
      }

      // 7c. Movement 3: FINISHED_PRODUCT_CREATION (+qty)
      const insertedFpMov = await tx
        .insert(stockMovements)
        .values({
          stockCategory: 'FINISHED_PRODUCT',
          stockLocation: 'FINISHED_GOODS',
          productId: prod.id,
          plasticPartId: null,
          movementType: 'FINISHED_PRODUCT_CREATION',
          quantity: qty,
          referenceTransactionId: null,
          receiptId: null,
          wrappingId: newWrap.id,
          adjustmentId: null,
          reason: null,
          createdBy: actorEmail,
        })
        .returning();

      const fpBalRes = await tx.execute(sql`
        SELECT COALESCE(SUM(quantity), 0)::int AS balance
        FROM stock_movements
        WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prod.id}
      `);
      const updatedFpBalance = Number(
        (((fpBalRes as any).rows ?? fpBalRes) as any[])[0]?.balance ?? 0
      );

      const movements: WrappingMovementSummary[] = [
        insertedPvcMov[0],
        insertedPpMov[0],
        insertedFpMov[0],
      ].map((m) => ({
        id: m.id,
        stockCategory: m.stockCategory as StockCategory,
        productId: m.productId,
        plasticPartId: m.plasticPartId,
        movementType: m.movementType as
          | 'PVC_CONSUMPTION'
          | 'PLASTIC_PART_CONSUMPTION'
          | 'FINISHED_PRODUCT_CREATION',
        quantity: m.quantity,
        wrappingId: newWrap.id,
        createdAt: m.createdAt.toISOString(),
      }));

      return {
        id: newWrap.id,
        idempotentReplay: false,
        idempotencyKey: newWrap.idempotencyKey,
        productId: prod.id,
        productReference: prod.reference,
        productDenomination: prod.denomination,
        productColor: prod.color,
        plasticPartId: part.id,
        plasticPartCode: part.code,
        plasticPartName: part.name,
        driveConfig: part.driveConfig,
        side: part.side,
        quantity: newWrap.quantity,
        createdBy: newWrap.createdBy,
        createdAt: newWrap.createdAt.toISOString(),
        movements,
        updatedBalances: {
          pvcStockBalance: currentPvcStock - qty,
          plasticPartStockBalance: currentPlasticPartStock - qty,
          finishedProductStockBalance: updatedFpBalance,
        },
      };
    });
  } catch (error: any) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    const pgCode = error?.cause?.code || error?.code;
    const pgConstraint = String(
      error?.cause?.constraint || error?.constraint || ''
    );
    if (
      pgCode === '23505' &&
      pgConstraint === 'wrapping_operations_idempotency_key_unique'
    ) {
      throw new DomainOperationError(
        `Duplicate wrapping operation idempotency key "${cleanIdempotencyKey}".`,
        409,
        'DUPLICATE_IDEMPOTENCY_KEY'
      );
    }
    console.error(
      'Database transaction failed in recordWrappingOperation:',
      error
    );
    throw new Error('Failed to execute wrapping operation.', {
      cause: error,
    });
  }
}

export async function recordInventoryAdjustment(
  params: {
    stockCategory: StockCategory;
    productId?: number | null;
    plasticPartId?: number | null;
    reference?: string | null;
    newBalance?: number;
    deltaQuantity?: number;
    reason: string;
    idempotencyKey: string;
    user: AuthenticatedDomainActor;
  },
  executor?: DbExecutor
): Promise<InventoryAdjustmentRecord> {
  const managerEmail = assertManagerRole(params.user);

  const cleanIdempotencyKey = assertSafeBoundedText(
    String(params.idempotencyKey || '').trim(),
    'Idempotency key',
    160,
    'INVALID_IDEMPOTENCY_KEY'
  );
  if (!cleanIdempotencyKey) {
    throw new DomainOperationError(
      'Idempotency key is required for inventory adjustments.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const cleanReason = assertSafeBoundedText(
    String(params.reason || '').trim(),
    'Adjustment reason',
    500,
    'MISSING_ADJUSTMENT_REASON'
  );
  if (!cleanReason) {
    throw new DomainOperationError(
      'A non-empty reason is required for inventory adjustments.',
      400,
      'MISSING_ADJUSTMENT_REASON'
    );
  }

  const category = String(params.stockCategory || '').trim() as StockCategory;
  if (
    category !== 'PVC' &&
    category !== 'PLASTIC_PART' &&
    category !== 'FINISHED_PRODUCT'
  ) {
    throw new DomainOperationError(
      'Invalid stock category. Must be PVC, PLASTIC_PART, or FINISHED_PRODUCT.',
      400,
      'INVALID_STOCK_CATEGORY'
    );
  }

  if (params.newBalance === undefined && params.deltaQuantity === undefined) {
    throw new DomainOperationError(
      'Either newBalance or deltaQuantity must be provided for an inventory adjustment.',
      400,
      'INVALID_STOCK_QUANTITY'
    );
  }

  if (
    params.newBalance !== undefined &&
    (!Number.isInteger(Number(params.newBalance)) ||
      Number(params.newBalance) > 1_000_000)
  ) {
    throw new DomainOperationError(
      'Target stock balance must be an integer.',
      400,
      'INVALID_STOCK_QUANTITY'
    );
  }

  if (
    params.deltaQuantity !== undefined &&
    (!Number.isInteger(Number(params.deltaQuantity)) ||
      Math.abs(Number(params.deltaQuantity)) > 1_000_000)
  ) {
    throw new DomainOperationError(
      'Adjustment delta quantity must be an integer.',
      400,
      'INVALID_STOCK_QUANTITY'
    );
  }

  const hasExplicitNewBalance = params.newBalance !== undefined;
  const hasExplicitDelta = params.deltaQuantity !== undefined;
  const targetNewBalanceParam = hasExplicitNewBalance
    ? Number(params.newBalance)
    : null;
  const deltaParam = hasExplicitDelta ? Number(params.deltaQuantity) : null;
  const stockLocation =
    category === 'FINISHED_PRODUCT' ? 'FINISHED_GOODS' : 'WAREHOUSE';

  try {
    return await withTransaction(executor, async (tx) => {
      let resolvedProductId: number | null = null;
      let resolvedPlasticPartId: number | null = null;
      let resolvedReferenceCode = '';

      // Query 1: Lock target product or plastic part row FOR UPDATE first
      if (category === 'PVC' || category === 'FINISHED_PRODUCT') {
        if (params.plasticPartId != null) {
          throw new DomainOperationError(
            `${category} adjustment cannot reference a Plastic Part ID.`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const pid =
          params.productId != null ? Number(params.productId) : undefined;
        const normRef = params.reference
          ? normalizeReference(params.reference)
          : '';
        if ((pid === undefined || Number.isNaN(pid) || pid <= 0) && !normRef) {
          throw new DomainOperationError(
            `A valid product ID or reference is required for ${category} adjustment.`,
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const lockedProdRes =
          pid !== undefined && pid > 0
            ? await tx.execute(sql`
                SELECT id, reference, is_active
                FROM products
                WHERE id = ${pid}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, reference, is_active
                FROM products
                WHERE reference = ${normRef}
                FOR UPDATE
              `);

        const prodRows = ((lockedProdRes as any).rows ??
          lockedProdRes) as any[];
        if (prodRows.length === 0 || !prodRows[0].is_active) {
          throw new DomainOperationError(
            'Selected product does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        resolvedProductId = Number(prodRows[0].id);
        resolvedReferenceCode = String(prodRows[0].reference);
      } else {
        if (params.productId != null) {
          throw new DomainOperationError(
            'PLASTIC_PART adjustment cannot reference a product ID.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const ppId =
          params.plasticPartId != null
            ? Number(params.plasticPartId)
            : undefined;
        const normCode = params.reference
          ? String(params.reference).trim().toUpperCase()
          : '';
        if (
          (ppId === undefined || Number.isNaN(ppId) || ppId <= 0) &&
          !normCode
        ) {
          throw new DomainOperationError(
            'A valid Plastic Part ID or code is required for PLASTIC_PART adjustment.',
            400,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        const lockedPartRes =
          ppId !== undefined && ppId > 0
            ? await tx.execute(sql`
                SELECT id, code, is_active
                FROM plastic_parts
                WHERE id = ${ppId}
                FOR UPDATE
              `)
            : await tx.execute(sql`
                SELECT id, code, is_active
                FROM plastic_parts
                WHERE code = ${normCode}
                FOR UPDATE
              `);

        const partRows = ((lockedPartRes as any).rows ??
          lockedPartRes) as any[];
        if (partRows.length === 0 || !partRows[0].is_active) {
          throw new DomainOperationError(
            'Selected Plastic Part variant does not exist or is inactive.',
            404,
            'INVALID_MATERIAL_REFERENCE'
          );
        }

        resolvedPlasticPartId = Number(partRows[0].id);
        resolvedReferenceCode = String(partRows[0].code);
      }

      // Query 2: Post-lock atomic CTE computing total + warehouse balances, checking duplicate key & constraints,
      // and inserting inventory_adjustments + stock_movements in 1 PostgreSQL round-trip
      const execRes = await tx.execute(sql`
        WITH
          dup_adj AS (
            SELECT id
            FROM inventory_adjustments
            WHERE idempotency_key = ${cleanIdempotencyKey}
            LIMIT 1
          ),
          bal AS (
            SELECT
              COALESCE(SUM(
                CASE
                  WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity
                  ELSE 0
                END
              ), 0)::int AS prev_balance,
              COALESCE(SUM(
                CASE
                  WHEN stock_location = 'WAREHOUSE' THEN quantity
                  WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                  ELSE 0
                END
              ), 0)::int AS warehouse_balance
            FROM stock_movements
            WHERE stock_category = ${category}
              AND (
                (${category} IN ('PVC', 'FINISHED_PRODUCT') AND product_id = ${resolvedProductId})
                OR (${category} = 'PLASTIC_PART' AND plastic_part_id = ${resolvedPlasticPartId})
              )
          ),
          calc AS (
            SELECT
              bal.prev_balance,
              bal.warehouse_balance,
              COALESCE(${deltaParam}::int, ${targetNewBalanceParam}::int - bal.prev_balance) AS delta_qty,
              COALESCE(${targetNewBalanceParam}::int, bal.prev_balance + ${deltaParam}::int) AS next_balance
            FROM bal
          ),
          ins_adj AS (
            INSERT INTO inventory_adjustments (
              idempotency_key, stock_category, product_id, plastic_part_id,
              previous_balance, new_balance, delta_quantity, reason, created_by
            )
            SELECT
              ${cleanIdempotencyKey},
              ${category},
              ${resolvedProductId},
              ${resolvedPlasticPartId},
              calc.prev_balance,
              calc.next_balance,
              calc.delta_qty,
              ${cleanReason},
              ${managerEmail}
            FROM calc
            WHERE NOT EXISTS (SELECT 1 FROM dup_adj)
              AND calc.next_balance = calc.prev_balance + calc.delta_qty
              AND calc.next_balance >= 0
              AND calc.delta_qty <> 0
              AND (
                ${category} = 'FINISHED_PRODUCT'
                OR calc.delta_qty > 0
                OR (calc.warehouse_balance + calc.delta_qty) >= 0
              )
            RETURNING
              id, idempotency_key, stock_category, product_id, plastic_part_id,
              previous_balance, new_balance, delta_quantity, reason, created_by, created_at
          ),
          ins_mov AS (
            INSERT INTO stock_movements (
              stock_category, stock_location, product_id, plastic_part_id,
              movement_type, quantity, reference_transaction_id, receipt_id,
              wrapping_id, adjustment_id, reason, created_by
            )
            SELECT
              ${category},
              ${stockLocation},
              ${resolvedProductId},
              ${resolvedPlasticPartId},
              CASE WHEN ins_adj.delta_quantity > 0 THEN 'POSITIVE_ADJUSTMENT' ELSE 'NEGATIVE_ADJUSTMENT' END,
              ins_adj.delta_quantity,
              NULL, NULL, NULL, ins_adj.id, ${cleanReason}, ${managerEmail}
            FROM ins_adj
            RETURNING id, movement_type
          )
        SELECT
          EXISTS (SELECT 1 FROM dup_adj) AS is_duplicate,
          (SELECT prev_balance FROM calc) AS prev_balance,
          (SELECT warehouse_balance FROM calc) AS warehouse_balance,
          (SELECT delta_qty FROM calc) AS delta_qty,
          (SELECT next_balance FROM calc) AS next_balance,
          (SELECT row_to_json(ins_adj) FROM ins_adj LIMIT 1) AS adj_row,
          (SELECT id FROM ins_mov LIMIT 1) AS mov_id,
          (SELECT movement_type FROM ins_mov LIMIT 1) AS mov_type
      `);

      const row = (((execRes as any).rows ?? execRes) as any[])[0] ?? {};

      if (row.is_duplicate) {
        throw new DomainOperationError(
          `Duplicate inventory adjustment idempotency key "${cleanIdempotencyKey}".`,
          409,
          'DUPLICATE_IDEMPOTENCY_KEY'
        );
      }

      const previousBalance = Number(row.prev_balance ?? 0);
      const currentWhBal = Number(row.warehouse_balance ?? 0);
      const deltaQuantity = Number(row.delta_qty ?? 0);
      const newBalance = Number(row.next_balance ?? 0);

      if (!row.adj_row) {
        if (newBalance !== previousBalance + deltaQuantity) {
          throw new DomainOperationError(
            `Inconsistent adjustment values: previousBalance (${previousBalance}) + deltaQuantity (${deltaQuantity}) !== newBalance (${newBalance}).`,
            400,
            'INCONSISTENT_ADJUSTMENT_BALANCES'
          );
        }
        if (newBalance < 0) {
          throw new DomainOperationError(
            `Inventory adjustment rejected: resulting stock balance (${newBalance} PCS) cannot be negative (current balance: ${previousBalance} PCS).`,
            400,
            'NEGATIVE_STOCK_NOT_ALLOWED'
          );
        }
        if (deltaQuantity === 0) {
          throw new DomainOperationError(
            'Inventory adjustment delta cannot be zero.',
            400,
            'ZERO_ADJUSTMENT_DELTA'
          );
        }
        if (
          (category === 'PVC' || category === 'PLASTIC_PART') &&
          deltaQuantity < 0 &&
          currentWhBal + deltaQuantity < 0
        ) {
          throw new DomainOperationError(
            `Inventory adjustment rejected: resulting WAREHOUSE stock (${currentWhBal + deltaQuantity} PCS) cannot be negative (${previousBalance - currentWhBal} PCS are already on PRODUCTION_LINE).`,
            400,
            'NEGATIVE_STOCK_NOT_ALLOWED'
          );
        }
        throw new DomainOperationError(
          'Inventory adjustment could not be applied.',
          400,
          'INVALID_STOCK_QUANTITY'
        );
      }

      const newAdjustment = row.adj_row;
      const movementType = String(row.mov_type) as
        | 'POSITIVE_ADJUSTMENT'
        | 'NEGATIVE_ADJUSTMENT';

      return {
        id: Number(newAdjustment.id),
        idempotentReplay: false,
        idempotencyKey: String(newAdjustment.idempotency_key),
        stockCategory: category,
        productId: resolvedProductId,
        plasticPartId: resolvedPlasticPartId,
        referenceCode: resolvedReferenceCode,
        previousBalance: Number(newAdjustment.previous_balance),
        newBalance: Number(newAdjustment.new_balance),
        deltaQuantity: Number(newAdjustment.delta_quantity),
        reason: String(newAdjustment.reason),
        createdBy: String(newAdjustment.created_by),
        createdAt: new Date(newAdjustment.created_at).toISOString(),
        movementId: Number(row.mov_id ?? 0),
        movementType,
      };
    });
  } catch (error: any) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    const pgCode = error?.cause?.code || error?.code;
    const pgConstraint = String(
      error?.cause?.constraint || error?.constraint || ''
    );
    if (
      pgCode === '23505' &&
      pgConstraint === 'inventory_adjustments_idempotency_key_unique'
    ) {
      throw new DomainOperationError(
        `Duplicate inventory adjustment idempotency key "${cleanIdempotencyKey}".`,
        409,
        'DUPLICATE_IDEMPOTENCY_KEY'
      );
    }
    console.error(
      'Database transaction failed in recordInventoryAdjustment:',
      error
    );
    throw new Error('Failed to record inventory adjustment.', {
      cause: error,
    });
  }
}

export async function updateStockInventoryQuantities(
  params: {
    updates: {
      productId?: number;
      plasticPartId?: number;
      reference?: string;
      stockCategory?: StockCategory;
      newQuantity: number;
      reason?: string;
      idempotencyKey?: string;
    }[];
    operatorId: string | null;
    userRole?: AccountRole;
    reason?: string;
  },
  executor?: DbExecutor
): Promise<{
  updatedCount: number;
  products: ProductWithStock[];
  adjustments: InventoryAdjustmentRecord[];
}> {
  if (!Array.isArray(params.updates) || params.updates.length === 0) {
    throw new DomainOperationError(
      'No stock quantity updates provided.',
      400,
      'EMPTY_INVENTORY_UPDATES'
    );
  }

  const verifiedManagerIdentity = (params.operatorId || '').trim();
  if (!verifiedManagerIdentity) {
    throw new DomainOperationError(
      'Verified manager identity is required for stock adjustments.',
      401,
      'MISSING_MANAGER_IDENTITY'
    );
  }

  const effectiveRole: AccountRole = params.userRole ?? 'MANAGER';
  if (effectiveRole !== 'MANAGER') {
    throw new DomainOperationError(
      'Forbidden: Manager permissions are required for stock adjustments.',
      403,
      'INSUFFICIENT_PERMISSIONS'
    );
  }

  for (const item of params.updates) {
    const qty = Number(item.newQuantity);
    if (!Number.isInteger(qty) || qty < 0 || qty > 1_000_000) {
      throw new DomainOperationError(
        'Stock quantity must be a whole number >= 0.',
        400,
        'INVALID_STOCK_QUANTITY'
      );
    }
    const itemReason = (item.reason ?? params.reason ?? '').trim();
    if (!itemReason) {
      throw new DomainOperationError(
        'A non-empty reason is required for stock adjustments.',
        400,
        'MISSING_ADJUSTMENT_REASON'
      );
    }
  }

  try {
    const adjustments: InventoryAdjustmentRecord[] = [];

    await withTransaction(executor, async (tx) => {
      for (const item of params.updates) {
        const category: StockCategory =
          item.stockCategory ?? 'FINISHED_PRODUCT';
        if (
          category !== 'PVC' &&
          category !== 'PLASTIC_PART' &&
          category !== 'FINISHED_PRODUCT'
        ) {
          throw new DomainOperationError(
            'Invalid stock category. Must be PVC, PLASTIC_PART, or FINISHED_PRODUCT.',
            400,
            'INVALID_STOCK_CATEGORY'
          );
        }

        const targetQuantity = Number(item.newQuantity);
        const itemReason = (item.reason ?? params.reason ?? '').trim();
        const uniqueSuffix = `${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 7)
          .toUpperCase()}`;
        const targetId = item.productId ?? item.plasticPartId ?? 0;
        const idempKey =
          item.idempotencyKey?.trim() ||
          `inv_adj_${category.toLowerCase()}_${targetId}_${uniqueSuffix}`;

        try {
          const adjRecord = await recordInventoryAdjustment(
            {
              stockCategory: category,
              productId: item.productId ?? null,
              plasticPartId: item.plasticPartId ?? null,
              reference: item.reference ?? null,
              newBalance: targetQuantity,
              reason: itemReason,
              idempotencyKey: idempKey,
              user: {
                email: verifiedManagerIdentity,
                role: effectiveRole,
              },
            },
            tx
          );
          adjustments.push(adjRecord);
        } catch (err: any) {
          // Skip unchanged rows inside a multi-row inventory batch without aborting the transaction
          if (
            err instanceof DomainOperationError &&
            err.code === 'ZERO_ADJUSTMENT_DELTA'
          ) {
            continue;
          }
          throw err;
        }
      }
    });

    const updatedProducts = await getFinishedProductStock(executor);
    return {
      updatedCount: adjustments.length,
      products: updatedProducts,
      adjustments,
    };
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error(
      'Database transaction failed in updateStockInventoryQuantities:',
      error
    );
    throw new Error('Failed to update stock inventory quantities.', {
      cause: error,
    });
  }
}

function mapStockMovementHistoryRow(r: any): StockMovementHistoryRecord {
  const stockCategory = String(r.stock_category) as StockCategory;
  const stockLocation = String(
    r.stock_location ||
      (stockCategory === 'FINISHED_PRODUCT' ? 'FINISHED_GOODS' : 'WAREHOUSE')
  ) as StockLocation;
  const sourceLocation =
    r.source_location != null
      ? (String(r.source_location) as StockLocation)
      : null;
  const destinationLocation =
    r.destination_location != null
      ? (String(r.destination_location) as StockLocation)
      : null;
  const movementType = String(r.movement_type) as StockMovementType;
  const receiptId = r.receipt_id != null ? Number(r.receipt_id) : null;
  const transferId = r.transfer_id != null ? Number(r.transfer_id) : null;
  const wrappingId = r.wrapping_id != null ? Number(r.wrapping_id) : null;
  const adjustmentId =
    r.adjustment_id != null ? Number(r.adjustment_id) : null;
  const referenceTransactionId =
    r.reference_transaction_id != null
      ? Number(r.reference_transaction_id)
      : null;

  let transactionType: StockTransactionType;
  if (receiptId !== null) {
    transactionType = 'RECEIPT';
  } else if (
    transferId !== null ||
    movementType === 'WAREHOUSE_TO_LINE_TRANSFER'
  ) {
    transactionType = 'TRANSFER';
  } else if (wrappingId !== null) {
    transactionType = 'WRAPPING';
  } else if (adjustmentId !== null) {
    transactionType = 'ADJUSTMENT';
  } else if (movementType === 'INVENTORY_ADJUSTMENT') {
    transactionType = 'LEGACY_ADJUSTMENT';
  } else {
    transactionType = 'PRODUCTION';
  }

  let driveConfig: DriveConfig | null = null;
  let side: VehicleSide | null = null;
  if (r.plastic_part_drive_config && r.plastic_part_side) {
    driveConfig = String(r.plastic_part_drive_config) as DriveConfig;
    side = String(r.plastic_part_side) as VehicleSide;
  } else if (r.product_denomination) {
    try {
      const parsed = parseProductDriveAndSide(String(r.product_denomination));
      driveConfig = parsed.driveConfig;
      side = parsed.side;
    } catch {
      driveConfig = null;
      side = null;
    }
  }

  const referenceCode =
    r.product_reference != null
      ? String(r.product_reference)
      : r.plastic_part_code != null
      ? String(r.plastic_part_code)
      : '';
  const referenceName =
    r.product_denomination != null
      ? String(r.product_denomination)
      : r.plastic_part_name != null
      ? String(r.plastic_part_name)
      : '';

  return {
    id: Number(r.id),
    stockCategory,
    stockLocation,
    sourceLocation,
    destinationLocation,
    movementType,
    transactionType,
    quantity: Number(r.quantity),
    productId: r.product_id != null ? Number(r.product_id) : null,
    plasticPartId:
      r.plastic_part_id != null ? Number(r.plastic_part_id) : null,
    referenceCode,
    referenceName,
    color: r.product_color != null ? String(r.product_color) : null,
    driveConfig,
    side,
    referenceTransactionId,
    receiptId,
    transferId,
    wrappingId,
    adjustmentId,
    reason: r.reason != null ? String(r.reason) : null,
    supplier: r.receipt_supplier != null ? String(r.receipt_supplier) : null,
    notes:
      r.receipt_notes != null
        ? String(r.receipt_notes)
        : r.transfer_notes != null
        ? String(r.transfer_notes)
        : null,
    deliveryDate:
      r.receipt_delivery_date != null
        ? String(r.receipt_delivery_date).slice(0, 10)
        : null,
    serialNumber:
      r.qr_serial_number != null ? String(r.qr_serial_number) : null,
    createdBy: r.created_by != null ? String(r.created_by) : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export async function getStockMovementHistory(
  filters?: StockMovementHistoryFilter,
  executor?: DbExecutor
): Promise<StockMovementHistoryRecord[]> {
  const runner = resolveExecutor(executor);
  const maxLimit = Math.min(Math.max(Number(filters?.limit) || 200, 1), 1000);

  if (
    filters?.stockCategory &&
    filters.stockCategory !== 'PVC' &&
    filters.stockCategory !== 'PLASTIC_PART' &&
    filters.stockCategory !== 'FINISHED_PRODUCT'
  ) {
    throw new DomainOperationError(
      'Invalid stockCategory filter. Must be PVC, PLASTIC_PART, or FINISHED_PRODUCT.',
      400,
      'INVALID_STOCK_CATEGORY'
    );
  }

  const allowedMovementTypes: StockMovementType[] = [
    'PRODUCTION_IN',
    'PVC_RECEIPT',
    'PLASTIC_PART_RECEIPT',
    'WAREHOUSE_TO_LINE_TRANSFER',
    'PVC_CONSUMPTION',
    'PLASTIC_PART_CONSUMPTION',
    'FINISHED_PRODUCT_CREATION',
    'POSITIVE_ADJUSTMENT',
    'NEGATIVE_ADJUSTMENT',
    'INVENTORY_ADJUSTMENT',
  ];
  if (
    filters?.movementType &&
    !allowedMovementTypes.includes(filters.movementType)
  ) {
    throw new DomainOperationError(
      `Invalid movementType filter "${filters.movementType}".`,
      400,
      'INVALID_MOVEMENT_TYPE'
    );
  }

  const allowedTransactionTypes: StockTransactionType[] = [
    'RECEIPT',
    'TRANSFER',
    'WRAPPING',
    'ADJUSTMENT',
    'PRODUCTION',
    'LEGACY_ADJUSTMENT',
  ];
  if (
    filters?.transactionType &&
    !allowedTransactionTypes.includes(filters.transactionType)
  ) {
    throw new DomainOperationError(
      `Invalid transactionType filter "${filters.transactionType}".`,
      400,
      'INVALID_TRANSACTION_TYPE'
    );
  }

  if (
    filters?.stockLocation &&
    filters.stockLocation !== 'WAREHOUSE' &&
    filters.stockLocation !== 'PRODUCTION_LINE' &&
    filters.stockLocation !== 'FINISHED_GOODS'
  ) {
    throw new DomainOperationError(
      'Invalid stockLocation filter. Must be WAREHOUSE, PRODUCTION_LINE, or FINISHED_GOODS.',
      400,
      'INVALID_STOCK_LOCATION'
    );
  }

  const refFilter = filters?.reference
    ? String(filters.reference).trim().toUpperCase()
    : '';
  const whereClauses: ReturnType<typeof sql>[] = [];

  if (filters?.stockCategory) {
    whereClauses.push(sql`sm.stock_category = ${filters.stockCategory}`);
  }
  if (filters?.stockLocation) {
    whereClauses.push(
      sql`COALESCE(sm.stock_location, CASE WHEN sm.stock_category = 'FINISHED_PRODUCT' THEN 'FINISHED_GOODS' ELSE 'WAREHOUSE' END) = ${filters.stockLocation}`
    );
  }
  if (filters?.movementType) {
    whereClauses.push(sql`sm.movement_type = ${filters.movementType}`);
  }
  if (filters?.transactionType) {
    switch (filters.transactionType) {
      case 'RECEIPT':
        whereClauses.push(sql`sm.receipt_id IS NOT NULL`);
        break;
      case 'TRANSFER':
        whereClauses.push(
          sql`sm.receipt_id IS NULL AND (sm.transfer_id IS NOT NULL OR sm.movement_type = 'WAREHOUSE_TO_LINE_TRANSFER')`
        );
        break;
      case 'WRAPPING':
        whereClauses.push(
          sql`sm.receipt_id IS NULL AND sm.transfer_id IS NULL AND sm.movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' AND sm.wrapping_id IS NOT NULL`
        );
        break;
      case 'ADJUSTMENT':
        whereClauses.push(
          sql`sm.receipt_id IS NULL AND sm.transfer_id IS NULL AND sm.movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' AND sm.wrapping_id IS NULL AND (sm.adjustment_id IS NOT NULL OR sm.movement_type = 'INVENTORY_ADJUSTMENT')`
        );
        break;
      case 'LEGACY_ADJUSTMENT':
        whereClauses.push(
          sql`sm.receipt_id IS NULL AND sm.transfer_id IS NULL AND sm.wrapping_id IS NULL AND sm.adjustment_id IS NULL AND sm.movement_type = 'INVENTORY_ADJUSTMENT'`
        );
        break;
      case 'PRODUCTION':
        whereClauses.push(
          sql`sm.receipt_id IS NULL AND sm.transfer_id IS NULL AND sm.movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' AND sm.wrapping_id IS NULL AND sm.adjustment_id IS NULL AND sm.movement_type <> 'INVENTORY_ADJUSTMENT'`
        );
        break;
    }
  }
  if (filters?.productId !== undefined && !Number.isNaN(Number(filters.productId))) {
    whereClauses.push(sql`sm.product_id = ${Number(filters.productId)}`);
  }
  if (
    filters?.plasticPartId !== undefined &&
    !Number.isNaN(Number(filters.plasticPartId))
  ) {
    whereClauses.push(sql`sm.plastic_part_id = ${Number(filters.plasticPartId)}`);
  }
  if (refFilter) {
    whereClauses.push(
      sql`UPPER(COALESCE(p.reference, pp.code, '')) = ${refFilter}`
    );
  }
  if (filters?.fromDate) {
    const rawFrom = filters.fromDate.trim();
    const fromIso =
      rawFrom.length === 10 ? `${rawFrom}T00:00:00.000Z` : rawFrom;
    const fromDateOnly = rawFrom.slice(0, 10);
    whereClauses.push(
      sql`(sm.created_at >= ${fromIso}::timestamptz OR (mr.delivery_date IS NOT NULL AND mr.delivery_date >= ${fromDateOnly}::date))`
    );
  }
  if (filters?.toDate) {
    const rawTo = filters.toDate.trim();
    const toIso = rawTo.length === 10 ? `${rawTo}T23:59:59.999Z` : rawTo;
    const toDateOnly = rawTo.slice(0, 10);
    whereClauses.push(
      sql`(sm.created_at <= ${toIso}::timestamptz OR (mr.delivery_date IS NOT NULL AND mr.delivery_date <= ${toDateOnly}::date))`
    );
  }

  const whereSql =
    whereClauses.length > 0
      ? sql`WHERE ${sql.join(whereClauses, sql` AND `)}`
      : sql``;

  try {
    const res = await runner.execute(sql`
      SELECT
        sm.id,
        sm.stock_category,
        sm.stock_location,
        COALESCE(sm.source_location, mt.source_location) AS source_location,
        COALESCE(sm.destination_location, mt.destination_location) AS destination_location,
        sm.movement_type,
        sm.quantity,
        sm.product_id,
        sm.plastic_part_id,
        sm.reference_transaction_id,
        sm.receipt_id,
        sm.transfer_id,
        sm.wrapping_id,
        sm.adjustment_id,
        COALESCE(sm.reason, ia.reason) AS reason,
        sm.created_by,
        sm.created_at,
        p.reference AS product_reference,
        p.denomination AS product_denomination,
        p.color AS product_color,
        pp.code AS plastic_part_code,
        pp.name AS plastic_part_name,
        pp.drive_config AS plastic_part_drive_config,
        pp.side AS plastic_part_side,
        mr.supplier AS receipt_supplier,
        mr.notes AS receipt_notes,
        mt.notes AS transfer_notes,
        mr.delivery_date AS receipt_delivery_date,
        qr.serial_number AS qr_serial_number
      FROM stock_movements sm
      LEFT JOIN products p ON p.id = sm.product_id
      LEFT JOIN plastic_parts pp ON pp.id = sm.plastic_part_id
      LEFT JOIN material_receipts mr ON mr.id = sm.receipt_id
      LEFT JOIN material_transfers mt ON mt.id = sm.transfer_id
      LEFT JOIN inventory_adjustments ia ON ia.id = sm.adjustment_id
      LEFT JOIN production_entries pe ON pe.id = sm.reference_transaction_id
      LEFT JOIN qr_codes qr ON qr.id = pe.qr_code_id
      ${whereSql}
      ORDER BY sm.created_at DESC, sm.id DESC
      LIMIT ${maxLimit}
    `);

    const rows = ((res as any).rows ?? res) as any[];
    return rows.map(mapStockMovementHistoryRow);
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error('Database query failed in getStockMovementHistory:', error);
    throw new Error('Failed to load stock movement history.', {
      cause: error,
    });
  }
}

export async function recordDirectProductionEntry(
  params: {
    productId: number;
    operatorFaceA: string;
    operatorFaceB: string;
    quantity?: number;
    operatorId: string | null;
    idempotencyKey?: string | null;
    simulateFailure?: boolean;
  },
  executor?: DbExecutor
): Promise<{
  idempotentReplay: boolean;
  product: ProductWithStock;
  entry: ProductionEntryRecord;
  qrRecord: QrCodeRecord;
  updatedMaterialBalances: DirectProductionMaterialBalances;
}> {
  const pid = Number(params.productId);
  const qty = params.quantity !== undefined ? Number(params.quantity) : 1;
  const faceA = assertSafeBoundedText(
    String(params.operatorFaceA || '').trim().toUpperCase(),
    'Operator Face A ID',
    64,
    'INVALID_OPERATOR_ID'
  );
  const faceB = assertSafeBoundedText(
    String(params.operatorFaceB || '').trim().toUpperCase(),
    'Operator Face B ID',
    64,
    'INVALID_OPERATOR_ID'
  );
  const verifiedAccountIdentity = (params.operatorId || '').trim();

  if (!verifiedAccountIdentity) {
    throw new DomainOperationError(
      'Authenticated operator identity is required.',
      401,
      'MISSING_OPERATOR_IDENTITY'
    );
  }

  if (!Number.isInteger(pid) || pid <= 0) {
    throw new DomainOperationError(
      'Invalid product ID.',
      400,
      'INVALID_PRODUCT_ID'
    );
  }

  if (!faceA || !faceB) {
    throw new DomainOperationError(
      'Both FACE A and FACE B Operator IDs are required.',
      400,
      'MISSING_OPERATOR_IDS'
    );
  }

  if (!Number.isInteger(qty) || qty <= 0 || qty > 10000) {
    throw new DomainOperationError(
      'Quantity must be a positive integer.',
      400,
      'INVALID_QUANTITY'
    );
  }

  let idempKey: string;
  if (params.idempotencyKey !== undefined && params.idempotencyKey !== null) {
    const cleanKey = assertSafeBoundedText(
      String(params.idempotencyKey).trim(),
      'Idempotency key',
      160,
      'INVALID_IDEMPOTENCY_KEY'
    );
    if (!cleanKey) {
      throw new DomainOperationError(
        'Idempotency key cannot be empty.',
        400,
        'INVALID_IDEMPOTENCY_KEY'
      );
    }
    idempKey = cleanKey;
  } else {
    const uniqueSuffix = `${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;
    idempKey = `direct_prod_${pid}_${uniqueSuffix}`;
  }

  const combinedOperatorDisplay = `FACE A: ${faceA} · FACE B: ${faceB}`;

  const computeMaterialAndProductBalances = async (
    tx: DbTransaction,
    prodId: number,
    plasticPartId: number
  ) => {
    const aggRes = await tx.execute(sql`
      SELECT
        COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prodId}), 0)::int AS fp_stock,
        COUNT(id) FILTER (WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prodId})::int AS fp_moves,
        COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PVC' AND product_id = ${prodId} AND stock_location = 'PRODUCTION_LINE'), 0)::int AS pvc_line,
        COALESCE(SUM(
          CASE
            WHEN stock_category = 'PVC' AND product_id = ${prodId} AND stock_location = 'WAREHOUSE' THEN quantity
            WHEN stock_category = 'PVC' AND product_id = ${prodId} AND source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
            ELSE 0
          END
        ), 0)::int AS pvc_whse,
        COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PVC' AND product_id = ${prodId} AND movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER'), 0)::int AS pvc_total,
        COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND stock_location = 'PRODUCTION_LINE'), 0)::int AS pp_line,
        COALESCE(SUM(
          CASE
            WHEN stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND stock_location = 'WAREHOUSE' THEN quantity
            WHEN stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
            ELSE 0
          END
        ), 0)::int AS pp_whse,
        COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER'), 0)::int AS pp_total
      FROM stock_movements
      WHERE (stock_category IN ('FINISHED_PRODUCT', 'PVC') AND product_id = ${prodId})
         OR (stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId})
    `);
    const row = (((aggRes as any).rows ?? aggRes) as any[])[0] ?? {};

    return {
      finishedStock: Number(row.fp_stock ?? 0),
      finishedMoveCount: Number(row.fp_moves ?? 0),
      pvcLineBalance: Number(row.pvc_line ?? 0),
      pvcWarehouseBalance: Number(row.pvc_whse ?? 0),
      pvcTotalBalance: Number(row.pvc_total ?? 0),
      ppLineBalance: Number(row.pp_line ?? 0),
      ppWarehouseBalance: Number(row.pp_whse ?? 0),
      ppTotalBalance: Number(row.pp_total ?? 0),
    };
  };

  const buildReplayResult = async (tx: DbTransaction, existingRow: any) => {
    const existingProdId = Number(existingRow.product_id);
    const existingQty = Number(existingRow.quantity);
    let existingFaceA = '';
    let existingFaceB = '';
    let serialFromMeta = '';

    if (existingRow.qr_metadata) {
      try {
        const parsedMeta = JSON.parse(String(existingRow.qr_metadata));
        existingFaceA = String(parsedMeta.operatorFaceA || '').trim().toUpperCase();
        existingFaceB = String(parsedMeta.operatorFaceB || '').trim().toUpperCase();
        serialFromMeta = String(parsedMeta.serialNumber || '').trim();
      } catch {
        // fallback below
      }
    }
    if ((!existingFaceA || !existingFaceB) && existingRow.operator_id) {
      const matchA = String(existingRow.operator_id).match(/FACE A:\s*([^·|]+)/i);
      const matchB = String(existingRow.operator_id).match(/FACE B:\s*([^·|]+)/i);
      if (matchA) existingFaceA = matchA[1].trim().toUpperCase();
      if (matchB) existingFaceB = matchB[1].trim().toUpperCase();
    }

    if (
      existingProdId !== pid ||
      existingQty !== qty ||
      existingFaceA !== faceA ||
      existingFaceB !== faceB
    ) {
      throw new DomainOperationError(
        'Idempotency key has already been used for a different production request.',
        409,
        'DUPLICATE_IDEMPOTENCY_KEY'
      );
    }

    const prodRows = await tx
      .select()
      .from(products)
      .where(eq(products.id, existingProdId))
      .limit(1);
    const qrRows = existingRow.qr_code_id
      ? await tx
          .select()
          .from(qrCodes)
          .where(eq(qrCodes.id, Number(existingRow.qr_code_id)))
          .limit(1)
      : await tx
          .select()
          .from(qrCodes)
          .where(eq(qrCodes.uniqueToken, String(existingRow.qr_code)))
          .limit(1);
    const fpMovRows = await tx
      .select()
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.referenceTransactionId, Number(existingRow.id)),
          eq(stockMovements.stockCategory, 'FINISHED_PRODUCT')
        )
      )
      .limit(1);

    const prod = prodRows[0];
    const qr = qrRows[0];
    const fpMov = fpMovRows[0];
    const mapping = parseProductDriveAndSide(prod.denomination);
    const ppRows = await tx
      .select()
      .from(plasticParts)
      .where(eq(plasticParts.code, mapping.compatiblePlasticPartCode))
      .limit(1);
    const pp = ppRows[0];

    const balances = await computeMaterialAndProductBalances(
      tx,
      prod.id,
      pp.id
    );

    const updatedProduct: ProductWithStock = {
      id: prod.id,
      reference: prod.reference,
      denomination: prod.denomination,
      color: prod.color,
      imageUrl: prod.imageUrl,
      isActive: prod.isActive,
      createdAt: prod.createdAt.toISOString(),
      updatedAt: prod.updatedAt.toISOString(),
      stockBalance: balances.finishedStock,
      movementCount: balances.finishedMoveCount,
    };

    const entryRecord: ProductionEntryRecord = {
      id: Number(existingRow.id),
      productId: prod.id,
      qrCodeId: existingRow.qr_code_id != null ? Number(existingRow.qr_code_id) : null,
      reference: prod.reference,
      denomination: prod.denomination,
      color: prod.color,
      imageUrl: prod.imageUrl,
      qrCode: String(existingRow.qr_code),
      serialNumber: qr?.serialNumber ?? (serialFromMeta || null),
      idempotencyKey: String(existingRow.idempotency_key),
      quantity: existingQty,
      operatorId: existingRow.operator_id ? String(existingRow.operator_id) : null,
      operatorFaceA: existingFaceA,
      operatorFaceB: existingFaceB,
      status: String(existingRow.status),
      createdAt: new Date(existingRow.created_at).toISOString(),
      movementId: fpMov?.id ?? 0,
      movementType: fpMov?.movementType ?? 'PRODUCTION_IN',
    };

    const qrRecord: QrCodeRecord = {
      id: qr.id,
      uniqueToken: qr.uniqueToken,
      productId: qr.productId,
      reference: prod.reference,
      denomination: prod.denomination,
      color: prod.color,
      imageUrl: prod.imageUrl,
      serialNumber: qr.serialNumber,
      status: qr.status as QrLifecycleStatus,
      createdAt: qr.createdAt.toISOString(),
      usedAt: qr.usedAt ? qr.usedAt.toISOString() : null,
      voidedAt: qr.voidedAt ? qr.voidedAt.toISOString() : null,
    };

    return {
      idempotentReplay: true,
      product: updatedProduct,
      entry: entryRecord,
      qrRecord,
      updatedMaterialBalances: {
        pvcProductId: prod.id,
        pvcReference: prod.reference,
        pvcProductionLineBalance: balances.pvcLineBalance,
        pvcWarehouseBalance: balances.pvcWarehouseBalance,
        pvcTotalBalance: balances.pvcTotalBalance,
        plasticPartId: pp.id,
        plasticPartCode: pp.code,
        plasticPartName: pp.name,
        plasticPartProductionLineBalance: balances.ppLineBalance,
        plasticPartWarehouseBalance: balances.ppWarehouseBalance,
        plasticPartTotalBalance: balances.ppTotalBalance,
        finishedProductBalance: balances.finishedStock,
      },
    };
  };

  return await withTransaction(executor, async (tx) => {
    // 1. Query 1 (Lock Acquisition + Fast Replay Check):
    //    Locks `products` FIRST (`MATERIALIZED`) then derives & locks `plastic_parts` SECOND
    //    in the exact global lock order (`products` -> `plastic_parts`) to eliminate deadlocks.
    const lockRes = await tx.execute(sql`
      WITH
        pre_existing AS (
          SELECT id, product_id, qr_code_id, qr_code, idempotency_key, quantity, operator_id, status, qr_metadata, created_at
          FROM production_entries
          WHERE idempotency_key = ${idempKey}
          LIMIT 1
        ),
        locked_prod AS MATERIALIZED (
          SELECT id, reference, denomination, color, image_url, is_active, created_at, updated_at
          FROM products
          WHERE id = ${pid} AND is_active = true
          FOR UPDATE
        ),
        locked_pp AS MATERIALIZED (
          SELECT pp.id, pp.code, pp.name, pp.drive_config, pp.side, pp.is_active
          FROM locked_prod lp
          JOIN plastic_parts pp ON pp.code = (
            CASE
              WHEN upper(lp.denomination) ~ '\\mDRIVER\\M'
               AND NOT (upper(lp.denomination) ~ '\\mPASSENGER\\M')
               AND upper(lp.denomination) ~ '\\mLHD\\M'
               AND NOT (upper(lp.denomination) ~ '\\mRHD\\M') THEN 'PLASTIC-DRIVER-LHD'
              WHEN upper(lp.denomination) ~ '\\mDRIVER\\M'
               AND NOT (upper(lp.denomination) ~ '\\mPASSENGER\\M')
               AND upper(lp.denomination) ~ '\\mRHD\\M'
               AND NOT (upper(lp.denomination) ~ '\\mLHD\\M') THEN 'PLASTIC-DRIVER-RHD'
              WHEN upper(lp.denomination) ~ '\\mPASSENGER\\M'
               AND NOT (upper(lp.denomination) ~ '\\mDRIVER\\M')
               AND upper(lp.denomination) ~ '\\mLHD\\M'
               AND NOT (upper(lp.denomination) ~ '\\mRHD\\M') THEN 'PLASTIC-PASSENGER-LHD'
              WHEN upper(lp.denomination) ~ '\\mPASSENGER\\M'
               AND NOT (upper(lp.denomination) ~ '\\mDRIVER\\M')
               AND upper(lp.denomination) ~ '\\mRHD\\M'
               AND NOT (upper(lp.denomination) ~ '\\mLHD\\M') THEN 'PLASTIC-PASSENGER-RHD'
              ELSE '__INVALID__'
            END
          )
          AND pp.is_active = true
          FOR UPDATE OF pp
        )
      SELECT
        (SELECT row_to_json(pre_existing) FROM pre_existing) AS pre_existing,
        (SELECT row_to_json(locked_prod) FROM locked_prod) AS prod,
        (SELECT row_to_json(locked_pp) FROM locked_pp) AS pp
    `);
    const lockRow = (((lockRes as any).rows ?? lockRes) as any[])[0] ?? {};

    if (lockRow.pre_existing) {
      return await buildReplayResult(tx, lockRow.pre_existing);
    }

    if (!lockRow.prod) {
      throw new DomainOperationError(
        'Product not found or inactive.',
        404,
        'PRODUCT_NOT_FOUND'
      );
    }

    const prodRow = lockRow.prod;
    const prodId = Number(prodRow.id);
    const reference = String(prodRow.reference);
    const denomination = String(prodRow.denomination);
    const color = String(prodRow.color);
    const imageUrl = String(prodRow.image_url);

    // Validates product denomination format cleanly if SQL CASE did not match a plastic part
    const mapping = parseProductDriveAndSide(denomination);

    if (!lockRow.pp) {
      throw new DomainOperationError(
        `Compatible Plastic Part (${mapping.compatiblePlasticPartCode}) not found or inactive.`,
        404,
        'PLASTIC_PART_NOT_FOUND'
      );
    }

    const ppRow = lockRow.pp;
    const plasticPartId = Number(ppRow.id);
    const plasticPartCode = String(ppRow.code);
    const plasticPartName = String(ppRow.name);

    // 2. Query 2 (Single Atomic Post-Lock Snapshot + Conditional CTE Insert):
    //    Executed strictly AFTER acquiring `products` + `plastic_parts` row locks so Read Committed
    //    sees all prior committed transactions. In ONE round-trip, checks post-lock idempotency,
    //    aggregates all 3 stock balances, derives next SN-XX-YYY serial without truncation, and
    //    conditionally inserts qr_codes + production_entries + 3 stock_movements atomically.
    const pidPadded = String(prodId).padStart(2, '0');
    const serialPrefixRegex = `^SN-${pidPadded}-([0-9]+)`;
    const serialPrefixLiteral = `SN-${pidPadded}-`;

    const execRes = await tx.execute(sql`
      WITH
        post_existing AS (
          SELECT id, product_id, qr_code_id, qr_code, idempotency_key, quantity, operator_id, status, qr_metadata, created_at
          FROM production_entries
          WHERE idempotency_key = ${idempKey}
          FOR UPDATE
        ),
        bal AS (
          SELECT
            COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prodId}), 0)::int AS fp_stock,
            COUNT(id) FILTER (WHERE stock_category = 'FINISHED_PRODUCT' AND product_id = ${prodId})::int AS fp_moves,
            COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PVC' AND product_id = ${prodId} AND stock_location = 'PRODUCTION_LINE'), 0)::int AS pvc_line,
            COALESCE(SUM(
              CASE
                WHEN stock_category = 'PVC' AND product_id = ${prodId} AND stock_location = 'WAREHOUSE' THEN quantity
                WHEN stock_category = 'PVC' AND product_id = ${prodId} AND source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS pvc_whse,
            COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PVC' AND product_id = ${prodId} AND movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER'), 0)::int AS pvc_total,
            COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND stock_location = 'PRODUCTION_LINE'), 0)::int AS pp_line,
            COALESCE(SUM(
              CASE
                WHEN stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND stock_location = 'WAREHOUSE' THEN quantity
                WHEN stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS pp_whse,
            COALESCE(SUM(quantity) FILTER (WHERE stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId} AND movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER'), 0)::int AS pp_total
          FROM stock_movements
          WHERE (stock_category IN ('FINISHED_PRODUCT', 'PVC') AND product_id = ${prodId})
             OR (stock_category = 'PLASTIC_PART' AND plastic_part_id = ${plasticPartId})
        ),
        next_meta AS (
          SELECT
            COALESCE((
              SELECT MAX((regexp_match(serial_number, ${serialPrefixRegex}))[1]::int)
              FROM qr_codes
              WHERE product_id = ${prodId}
            ), 0) + 1 AS next_seq,
            TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS date_str
        ),
        computed AS (
          SELECT
            ${serialPrefixLiteral}::text || (
              CASE
                WHEN nm.next_seq < 1000 THEN LPAD(nm.next_seq::text, 3, '0')
                ELSE nm.next_seq::text
              END
            ) AS serial_number,
            nm.date_str
          FROM next_meta nm
        ),
        payload_data AS (
          SELECT
            c.serial_number,
            c.date_str,
            'REF: ' || ${reference}::text ||
            ' | PART: ' || ${denomination}::text ||
            ' | COLOR: ' || ${color}::text ||
            ' | SN: ' || c.serial_number ||
            ' | FACE A: ' || ${faceA}::text ||
            ' | FACE B: ' || ${faceB}::text ||
            ' | DATE: ' || c.date_str ||
            ' | QTY: ' || ${qty}::text || ' PCS' AS qr_payload,
            json_build_object(
              'serialNumber', c.serial_number,
              'reference', ${reference}::text,
              'operatorFaceA', ${faceA}::text,
              'operatorFaceB', ${faceB}::text,
              'date', c.date_str,
              'authenticatedAccount', ${verifiedAccountIdentity}::text,
              'consumedPvcReference', ${reference}::text,
              'consumedPlasticPartCode', ${plasticPartCode}::text
            )::text AS metadata_json
          FROM computed c
        ),
        ins_qr AS (
          INSERT INTO qr_codes (unique_token, product_id, serial_number, status, used_at)
          SELECT pd.qr_payload, ${prodId}, pd.serial_number, 'USED', NOW()
          FROM payload_data pd
          CROSS JOIN bal
          WHERE NOT EXISTS (SELECT 1 FROM post_existing)
            AND bal.pvc_line >= ${qty}
            AND bal.pp_line >= ${qty}
          RETURNING id, unique_token, product_id, serial_number, status, created_at, used_at, voided_at
        ),
        ins_entry AS (
          INSERT INTO production_entries (product_id, qr_code_id, qr_code, idempotency_key, quantity, operator_id, status, qr_metadata)
          SELECT ${prodId}, ins_qr.id, ins_qr.unique_token, ${idempKey}, ${qty}, ${combinedOperatorDisplay}, 'APPROVED', pd.metadata_json
          FROM ins_qr
          CROSS JOIN payload_data pd
          RETURNING id, product_id, qr_code_id, qr_code, idempotency_key, quantity, operator_id, status, qr_metadata, created_at
        ),
        ins_moves AS (
          INSERT INTO stock_movements (
            stock_category, stock_location, source_location, destination_location,
            product_id, plastic_part_id, movement_type, quantity,
            reference_transaction_id, receipt_id, wrapping_id, adjustment_id, transfer_id, reason, created_by
          )
          SELECT
            v.stock_category,
            v.stock_location,
            NULL,
            NULL,
            v.product_id,
            v.plastic_part_id,
            v.movement_type,
            v.quantity,
            ins_entry.id,
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            ${verifiedAccountIdentity}
          FROM ins_entry
          CROSS JOIN (
            VALUES
              ('PVC', 'PRODUCTION_LINE', ${prodId}::int, NULL::int, 'PVC_CONSUMPTION', ${-qty}::int),
              ('PLASTIC_PART', 'PRODUCTION_LINE', NULL::int, ${plasticPartId}::int, 'PLASTIC_PART_CONSUMPTION', ${-qty}::int),
              ('FINISHED_PRODUCT', 'FINISHED_GOODS', ${prodId}::int, NULL::int, 'PRODUCTION_IN', ${qty}::int)
          ) AS v(stock_category, stock_location, product_id, plastic_part_id, movement_type, quantity)
          RETURNING id, movement_type
        )
      SELECT
        (SELECT row_to_json(post_existing) FROM post_existing LIMIT 1) AS post_existing,
        (SELECT fp_stock FROM bal) AS fp_stock,
        (SELECT fp_moves FROM bal) AS fp_moves,
        (SELECT pvc_line FROM bal) AS pvc_line,
        (SELECT pvc_whse FROM bal) AS pvc_whse,
        (SELECT pvc_total FROM bal) AS pvc_total,
        (SELECT pp_line FROM bal) AS pp_line,
        (SELECT pp_whse FROM bal) AS pp_whse,
        (SELECT pp_total FROM bal) AS pp_total,
        (SELECT row_to_json(ins_qr) FROM ins_qr LIMIT 1) AS qr_row,
        (SELECT row_to_json(ins_entry) FROM ins_entry LIMIT 1) AS entry_row,
        (SELECT id FROM ins_moves WHERE movement_type = 'PRODUCTION_IN' LIMIT 1) AS fp_movement_id
    `);

    const stateRow = (((execRes as any).rows ?? execRes) as any[])[0] ?? {};

    if (stateRow.post_existing) {
      return await buildReplayResult(tx, stateRow.post_existing);
    }

    const pvcLineAvailable = Number(stateRow.pvc_line ?? 0);
    const pvcWhseAvailable = Number(stateRow.pvc_whse ?? 0);
    const pvcTotalAvailable = Number(stateRow.pvc_total ?? 0);
    const ppLineAvailable = Number(stateRow.pp_line ?? 0);
    const ppWhseAvailable = Number(stateRow.pp_whse ?? 0);
    const ppTotalAvailable = Number(stateRow.pp_total ?? 0);
    const fpStockBefore = Number(stateRow.fp_stock ?? 0);
    const fpMovesBefore = Number(stateRow.fp_moves ?? 0);

    // 3. Reject cleanly when either PRODUCTION_LINE material was insufficient (nothing was inserted)
    if (pvcLineAvailable < qty && ppLineAvailable < qty) {
      throw new DomainOperationError(
        `Insufficient PRODUCTION_LINE materials for ${reference} (${denomination}): PVC ${reference} has ${pvcLineAvailable} PCS available (requires ${qty} PCS), and Plastic Part ${plasticPartCode} (${plasticPartName}) has ${ppLineAvailable} PCS available (requires ${qty} PCS). Transfer materials from Warehouse to Production Line first.`,
        409,
        'INSUFFICIENT_PRODUCTION_LINE_MATERIALS'
      );
    }
    if (pvcLineAvailable < qty) {
      throw new DomainOperationError(
        `Insufficient PVC on PRODUCTION_LINE for ${reference} (${denomination}): available ${pvcLineAvailable} PCS, required ${qty} PCS. Transfer PVC ${reference} from Warehouse to Production Line first.`,
        409,
        'INSUFFICIENT_LINE_PVC_STOCK'
      );
    }
    if (ppLineAvailable < qty) {
      throw new DomainOperationError(
        `Insufficient Plastic Part on PRODUCTION_LINE for ${plasticPartCode} (${plasticPartName}): available ${ppLineAvailable} PCS, required ${qty} PCS. Transfer ${plasticPartCode} from Warehouse to Production Line first.`,
        409,
        'INSUFFICIENT_LINE_PLASTIC_PART_STOCK'
      );
    }

    if (params.simulateFailure) {
      throw new DomainOperationError(
        'Simulated failure after partial production consumption; rolling back entire transaction.',
        500,
        'SIMULATED_PRODUCTION_FAILURE'
      );
    }

    const insertedQr = stateRow.qr_row;
    const insertedEntry = stateRow.entry_row;
    const fpMovementId = Number(stateRow.fp_movement_id ?? 0);
    const serialNumber = String(insertedQr.serial_number);
    const qrPayload = String(insertedQr.unique_token);

    // Compute exact post-commit balances deterministically from locked pre-commit state + committed deltas
    const finishedStockAfter = fpStockBefore + qty;
    const finishedMoveCountAfter = fpMovesBefore + 1;
    const pvcLineAfter = pvcLineAvailable - qty;
    const pvcTotalAfter = pvcTotalAvailable - qty;
    const ppLineAfter = ppLineAvailable - qty;
    const ppTotalAfter = ppTotalAvailable - qty;

    const updatedProduct: ProductWithStock = {
      id: prodId,
      reference,
      denomination,
      color,
      imageUrl,
      isActive: Boolean(prodRow.is_active),
      createdAt: new Date(prodRow.created_at).toISOString(),
      updatedAt: new Date(prodRow.updated_at).toISOString(),
      stockBalance: finishedStockAfter,
      movementCount: finishedMoveCountAfter,
    };

    const entryRecord: ProductionEntryRecord = {
      id: Number(insertedEntry.id),
      productId: prodId,
      qrCodeId: Number(insertedQr.id),
      reference,
      denomination,
      color,
      imageUrl,
      qrCode: qrPayload,
      serialNumber,
      idempotencyKey: idempKey,
      quantity: qty,
      operatorId: combinedOperatorDisplay,
      operatorFaceA: faceA,
      operatorFaceB: faceB,
      status: 'APPROVED',
      createdAt: new Date(insertedEntry.created_at).toISOString(),
      movementId: fpMovementId,
      movementType: 'PRODUCTION_IN',
    };

    const qrRecord: QrCodeRecord = {
      id: Number(insertedQr.id),
      uniqueToken: qrPayload,
      productId: prodId,
      reference,
      denomination,
      color,
      imageUrl,
      serialNumber,
      status: 'USED' as QrLifecycleStatus,
      createdAt: new Date(insertedQr.created_at).toISOString(),
      usedAt: insertedQr.used_at
        ? new Date(insertedQr.used_at).toISOString()
        : new Date().toISOString(),
      voidedAt: null,
    };

    return {
      idempotentReplay: false,
      product: updatedProduct,
      entry: entryRecord,
      qrRecord,
      updatedMaterialBalances: {
        pvcProductId: prodId,
        pvcReference: reference,
        pvcProductionLineBalance: pvcLineAfter,
        pvcWarehouseBalance: pvcWhseAvailable,
        pvcTotalBalance: pvcTotalAfter,
        plasticPartId,
        plasticPartCode,
        plasticPartName,
        plasticPartProductionLineBalance: ppLineAfter,
        plasticPartWarehouseBalance: ppWhseAvailable,
        plasticPartTotalBalance: ppTotalAfter,
        finishedProductBalance: finishedStockAfter,
      },
    };
  });
}

function normalizeIncomingBatchLookupCode(rawInput: string): string {
  const trimmed = String(rawInput || '').trim().toUpperCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('POMOS-PKG|')) {
    return trimmed.slice('POMOS-PKG|'.length).trim();
  }
  if (trimmed.startsWith('BATCH ID:')) {
    return trimmed.slice('BATCH ID:'.length).trim();
  }
  if (trimmed.startsWith('BATCH:')) {
    return trimmed.slice('BATCH:'.length).trim();
  }
  return trimmed;
}

export async function identifyIncomingBatchQr(
  rawCode: string,
  executor?: DbExecutor
): Promise<IncomingBatchTraceabilityResult | null> {
  const runner = resolveExecutor(executor);
  const code = normalizeIncomingBatchLookupCode(rawCode);
  if (!code) {
    throw new DomainOperationError(
      'Enter or scan an incoming batch QR code.',
      400,
      'EMPTY_BATCH_CODE'
    );
  }

  try {
    // Single PostgreSQL CTE query returning batch + receipt + live S1/S2/total balances +
    // recent matching transfers (25) + recent matching movements (25) in 1 round-trip
    const res = await runner.execute(sql`
      WITH
        target_batch AS (
          SELECT
            b.id AS b_id,
            b.batch_code AS b_batch_code,
            b.receipt_id AS b_receipt_id,
            b.material_category AS b_material_category,
            b.product_id AS b_product_id,
            b.plastic_part_id AS b_plastic_part_id,
            b.reference_code AS b_reference_code,
            b.reference_name AS b_reference_name,
            b.package_index AS b_package_index,
            b.total_packages AS b_total_packages,
            b.package_quantity AS b_package_quantity,
            b.delivery_date AS b_delivery_date,
            b.created_at AS b_created_at,
            mr.quantity AS r_quantity,
            mr.delivery_date AS r_delivery_date,
            mr.supplier AS r_supplier,
            mr.notes AS r_notes,
            mr.created_by AS r_created_by,
            mr.created_at AS r_created_at
          FROM incoming_material_batches b
          INNER JOIN material_receipts mr ON mr.id = b.receipt_id
          WHERE b.batch_code = ${code}
          LIMIT 1
        ),
        stock_bal AS (
          SELECT
            COALESCE(SUM(
              CASE
                WHEN sm.stock_location = 'WAREHOUSE' THEN sm.quantity
                WHEN sm.source_location = 'WAREHOUSE' AND sm.movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -sm.quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_balance,
            COALESCE(SUM(
              CASE
                WHEN sm.stock_location = 'PRODUCTION_LINE' THEN sm.quantity
                ELSE 0
              END
            ), 0)::int AS production_line_balance,
            COALESCE(SUM(
              CASE
                WHEN sm.movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN sm.quantity
                ELSE 0
              END
            ), 0)::int AS total_balance
          FROM target_batch tb
          LEFT JOIN stock_movements sm
            ON sm.stock_category = tb.b_material_category
           AND (
             (tb.b_material_category = 'PVC' AND sm.product_id = tb.b_product_id)
             OR (tb.b_material_category = 'PLASTIC_PART' AND sm.plastic_part_id = tb.b_plastic_part_id)
           )
        ),
        recent_transfers AS (
          SELECT
            mt.id,
            mt.idempotency_key,
            mt.material_category,
            mt.product_id,
            mt.plastic_part_id,
            mt.reference_code,
            mt.quantity,
            mt.source_location,
            mt.destination_location,
            mt.notes,
            mt.created_by,
            mt.created_at,
            COALESCE(p.denomination, pp.name, mt.reference_code) AS reference_name,
            COALESCE(sm.id, 0)::int AS movement_id,
            (SELECT warehouse_balance FROM stock_bal) AS current_warehouse_balance,
            (SELECT production_line_balance FROM stock_bal) AS current_production_line_balance
          FROM target_batch tb
          INNER JOIN material_transfers mt
            ON mt.material_category = tb.b_material_category
           AND (
             (tb.b_material_category = 'PVC' AND mt.product_id = tb.b_product_id)
             OR (tb.b_material_category = 'PLASTIC_PART' AND mt.plastic_part_id = tb.b_plastic_part_id)
           )
           AND mt.created_at >= tb.r_created_at
          LEFT JOIN products p ON p.id = mt.product_id
          LEFT JOIN plastic_parts pp ON pp.id = mt.plastic_part_id
          LEFT JOIN stock_movements sm ON sm.transfer_id = mt.id
          ORDER BY mt.created_at DESC, mt.id DESC
          LIMIT 25
        ),
        recent_movements AS (
          SELECT
            sm.id,
            sm.stock_category,
            sm.stock_location,
            COALESCE(sm.source_location, mt.source_location) AS source_location,
            COALESCE(sm.destination_location, mt.destination_location) AS destination_location,
            sm.movement_type,
            sm.quantity,
            sm.product_id,
            sm.plastic_part_id,
            sm.reference_transaction_id,
            sm.receipt_id,
            sm.transfer_id,
            sm.wrapping_id,
            sm.adjustment_id,
            COALESCE(sm.reason, ia.reason) AS reason,
            sm.created_by,
            sm.created_at,
            p.reference AS product_reference,
            p.denomination AS product_denomination,
            p.color AS product_color,
            pp.code AS plastic_part_code,
            pp.name AS plastic_part_name,
            pp.drive_config AS plastic_part_drive_config,
            pp.side AS plastic_part_side,
            mr.supplier AS receipt_supplier,
            mr.notes AS receipt_notes,
            mt.notes AS transfer_notes,
            mr.delivery_date AS receipt_delivery_date,
            qr.serial_number AS qr_serial_number
          FROM target_batch tb
          INNER JOIN stock_movements sm
            ON sm.stock_category = tb.b_material_category
           AND (
             (tb.b_material_category = 'PVC' AND sm.product_id = tb.b_product_id)
             OR (tb.b_material_category = 'PLASTIC_PART' AND sm.plastic_part_id = tb.b_plastic_part_id)
           )
          LEFT JOIN products p ON p.id = sm.product_id
          LEFT JOIN plastic_parts pp ON pp.id = sm.plastic_part_id
          LEFT JOIN material_receipts mr ON mr.id = sm.receipt_id
          LEFT JOIN material_transfers mt ON mt.id = sm.transfer_id
          LEFT JOIN inventory_adjustments ia ON ia.id = sm.adjustment_id
          LEFT JOIN production_entries pe ON pe.id = sm.reference_transaction_id
          LEFT JOIN qr_codes qr ON qr.id = pe.qr_code_id
          WHERE sm.created_at >= tb.r_created_at
             OR (mr.delivery_date IS NOT NULL AND mr.delivery_date >= (tb.r_created_at AT TIME ZONE 'UTC')::date)
          ORDER BY sm.created_at DESC, sm.id DESC
          LIMIT 25
        )
      SELECT
        tb.*,
        sb.warehouse_balance,
        sb.production_line_balance,
        sb.total_balance,
        COALESCE((SELECT json_agg(t) FROM recent_transfers t), '[]'::json) AS transfers_json,
        COALESCE((SELECT json_agg(m) FROM recent_movements m), '[]'::json) AS movements_json
      FROM target_batch tb
      CROSS JOIN stock_bal sb
    `);

    const rows = ((res as any).rows ?? res) as any[];
    if (rows.length === 0) {
      return null;
    }

    const row = rows[0];
    const materialCategory = String(
      row.b_material_category
    ) as IncomingMaterialCategory;
    const productId =
      row.b_product_id != null ? Number(row.b_product_id) : null;
    const plasticPartId =
      row.b_plastic_part_id != null ? Number(row.b_plastic_part_id) : null;

    const batch: IncomingMaterialBatchRecord = {
      id: Number(row.b_id),
      batchCode: String(row.b_batch_code),
      qrPayload: String(row.b_batch_code),
      receiptId: Number(row.b_receipt_id),
      materialCategory,
      productId,
      plasticPartId,
      referenceCode: String(row.b_reference_code),
      referenceName: String(row.b_reference_name),
      packageIndex: Number(row.b_package_index),
      totalPackages: Number(row.b_total_packages),
      packageQuantity: Number(row.b_package_quantity),
      deliveryDate: String(row.b_delivery_date).slice(0, 10),
      createdAt: new Date(row.b_created_at).toISOString(),
    };

    const rawTransfers = Array.isArray(row.transfers_json)
      ? row.transfers_json
      : [];
    const rawMovements = Array.isArray(row.movements_json)
      ? row.movements_json
      : [];

    return {
      found: true,
      batch,
      receipt: {
        id: Number(row.b_receipt_id),
        materialCategory,
        referenceCode: String(row.b_reference_code),
        referenceName: String(row.b_reference_name),
        quantity: Number(row.r_quantity),
        deliveryDate: String(row.r_delivery_date).slice(0, 10),
        supplier: row.r_supplier != null ? String(row.r_supplier) : null,
        notes: row.r_notes != null ? String(row.r_notes) : null,
        createdBy: String(row.r_created_by),
        createdAt: new Date(row.r_created_at).toISOString(),
        packageCount: batch.totalPackages,
      },
      currentStock: {
        warehouseBalance: Number(row.warehouse_balance ?? 0),
        productionLineBalance: Number(row.production_line_balance ?? 0),
        totalMaterialBalance: Number(row.total_balance ?? 0),
      },
      transfers: rawTransfers.map(mapMaterialTransferRow),
      movements: rawMovements.map(mapStockMovementHistoryRow),
    };
  } catch (error) {
    if (error instanceof DomainOperationError) {
      throw error;
    }
    console.error('Database query failed in identifyIncomingBatchQr:', error);
    throw new Error('Failed to look up incoming material batch QR.', {
      cause: error,
    });
  }
}

export interface WorkspaceSnapshotResult {
  products: ProductWithStock[];
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  materialTransfers: MaterialTransferRecord[];
  recentEntries: ProductionEntryRecord[];
  materialReceipts: MaterialReceiptRecord[];
  recentMovements: StockMovementHistoryRecord[];
}

/**
 * Single-query, MVCC-consistent workspace bootstrap loader.
 * Replaces 4–7 parallel HTTP + 8 SQL round-trips with 1 single PostgreSQL CTE query
 * while strictly gating manager-only audit streams (`recentEntries`, `materialReceipts`, `recentMovements`).
 */
export async function getWorkspaceSnapshot(
  options: {
    isManager: boolean;
    transfersLimit?: number;
    entriesLimit?: number;
    receiptsLimit?: number;
    movementsLimit?: number;
  },
  executor?: DbExecutor
): Promise<WorkspaceSnapshotResult> {
  const runner = resolveExecutor(executor);
  const isManager = Boolean(options.isManager);
  const transfersLimit = Math.min(
    Math.max(Number(options.transfersLimit) || 200, 1),
    1000
  );
  const entriesLimit = isManager
    ? Math.min(Math.max(Number(options.entriesLimit) || 500, 1), 1000)
    : 0;
  const receiptsLimit = isManager
    ? Math.min(Math.max(Number(options.receiptsLimit) || 200, 1), 1000)
    : 0;
  const movementsLimit = isManager
    ? Math.min(Math.max(Number(options.movementsLimit) || 80, 1), 1000)
    : 0;

  const executeSnapshotQuery = async () => {
    const res = await runner.execute(sql`
      WITH
        fp_agg AS (
          SELECT
            product_id,
            SUM(quantity)::int AS total_quantity,
            COUNT(id)::int AS movement_count
          FROM stock_movements
          WHERE stock_category = 'FINISHED_PRODUCT'
          GROUP BY product_id
        ),
        qr_agg AS (
          SELECT
            product_id,
            COUNT(id) FILTER (WHERE status = 'GENERATED')::int AS generated_cnt,
            COUNT(id) FILTER (WHERE status = 'USED')::int AS used_cnt
          FROM qr_codes
          GROUP BY product_id
        ),
        pvc_agg AS (
          SELECT
            product_id,
            COALESCE(SUM(
              CASE
                WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity
                ELSE 0
              END
            ), 0)::int AS total_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS production_line_quantity,
            COUNT(id)::int AS movement_count
          FROM stock_movements
          WHERE stock_category = 'PVC'
          GROUP BY product_id
        ),
        pp_agg AS (
          SELECT
            plastic_part_id,
            COALESCE(SUM(
              CASE
                WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity
                ELSE 0
              END
            ), 0)::int AS total_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'WAREHOUSE' THEN quantity
                WHEN source_location = 'WAREHOUSE' AND movement_type = 'WAREHOUSE_TO_LINE_TRANSFER' THEN -quantity
                ELSE 0
              END
            ), 0)::int AS warehouse_quantity,
            COALESCE(SUM(
              CASE
                WHEN stock_location = 'PRODUCTION_LINE' THEN quantity
                ELSE 0
              END
            ), 0)::int AS production_line_quantity,
            COUNT(id)::int AS movement_count
          FROM stock_movements
          WHERE stock_category = 'PLASTIC_PART'
          GROUP BY plastic_part_id
        ),
        prod_rows AS (
          SELECT
            p.id,
            p.reference,
            p.denomination,
            p.color,
            p.image_url,
            p.is_active,
            p.created_at,
            p.updated_at,
            COALESCE(fp.total_quantity, 0)::int AS fp_stock_balance,
            COALESCE(fp.movement_count, 0)::int AS fp_movement_count,
            COALESCE(qr.generated_cnt, 0)::int AS generated_qr_count,
            COALESCE(qr.used_cnt, 0)::int AS used_qr_count,
            COALESCE(pvc.total_quantity, 0)::int AS pvc_stock_balance,
            COALESCE(pvc.warehouse_quantity, 0)::int AS pvc_warehouse_balance,
            COALESCE(pvc.production_line_quantity, 0)::int AS pvc_line_balance,
            COALESCE(pvc.movement_count, 0)::int AS pvc_movement_count
          FROM products p
          LEFT JOIN fp_agg fp ON fp.product_id = p.id
          LEFT JOIN qr_agg qr ON qr.product_id = p.id
          LEFT JOIN pvc_agg pvc ON pvc.product_id = p.id
          WHERE p.is_active = true
          ORDER BY p.id
        ),
        pp_rows AS (
          SELECT
            pp.id,
            pp.code,
            pp.name,
            pp.drive_config,
            pp.side,
            pp.is_active,
            pp.created_at,
            COALESCE(ppa.total_quantity, 0)::int AS stock_balance,
            COALESCE(ppa.warehouse_quantity, 0)::int AS warehouse_balance,
            COALESCE(ppa.production_line_quantity, 0)::int AS production_line_balance,
            COALESCE(ppa.movement_count, 0)::int AS movement_count
          FROM plastic_parts pp
          LEFT JOIN pp_agg ppa ON ppa.plastic_part_id = pp.id
          WHERE pp.is_active = true
          ORDER BY pp.id
        ),
        transfer_rows AS (
          SELECT
            mt.id,
            mt.idempotency_key,
            mt.material_category,
            mt.product_id,
            mt.plastic_part_id,
            mt.reference_code,
            mt.quantity,
            mt.source_location,
            mt.destination_location,
            mt.notes,
            mt.created_by,
            mt.created_at,
            COALESCE(p.denomination, pp.name, mt.reference_code) AS reference_name,
            COALESCE(sm.id, 0)::int AS movement_id,
            CASE
              WHEN mt.material_category = 'PVC' THEN COALESCE(pvc.warehouse_quantity, 0)
              ELSE COALESCE(ppa.warehouse_quantity, 0)
            END::int AS current_warehouse_balance,
            CASE
              WHEN mt.material_category = 'PVC' THEN COALESCE(pvc.production_line_quantity, 0)
              ELSE COALESCE(ppa.production_line_quantity, 0)
            END::int AS current_production_line_balance
          FROM (
            SELECT *
            FROM material_transfers
            ORDER BY created_at DESC, id DESC
            LIMIT ${transfersLimit}
          ) mt
          LEFT JOIN products p ON p.id = mt.product_id
          LEFT JOIN plastic_parts pp ON pp.id = mt.plastic_part_id
          LEFT JOIN stock_movements sm ON sm.transfer_id = mt.id
          LEFT JOIN pvc_agg pvc ON pvc.product_id = mt.product_id
          LEFT JOIN pp_agg ppa ON ppa.plastic_part_id = mt.plastic_part_id
          ORDER BY mt.created_at DESC, mt.id DESC
        ),
        entry_rows AS (
          SELECT
            pe.id,
            pe.product_id,
            pe.qr_code_id,
            p.reference,
            p.denomination,
            p.color,
            p.image_url,
            pe.qr_code,
            pe.idempotency_key,
            pe.quantity,
            pe.operator_id,
            pe.status,
            pe.qr_metadata,
            pe.created_at,
            sm.id AS movement_id,
            sm.movement_type
          FROM production_entries pe
          INNER JOIN products p ON p.id = pe.product_id
          INNER JOIN stock_movements sm
            ON sm.reference_transaction_id = pe.id
           AND sm.stock_category = 'FINISHED_PRODUCT'
          WHERE ${isManager}
          ORDER BY pe.created_at DESC, pe.id DESC
          LIMIT ${entriesLimit}
        ),
        receipt_rows AS (
          SELECT
            mr.id,
            mr.idempotency_key,
            mr.material_category,
            mr.product_id,
            mr.plastic_part_id,
            mr.reference_code,
            mr.quantity,
            mr.delivery_date,
            mr.supplier,
            mr.notes,
            mr.created_by,
            mr.created_at,
            COALESCE(p.denomination, pp.name, mr.reference_code) AS reference_name,
            COALESCE(sm.id, 0)::int AS movement_id,
            COALESCE(sm.stock_location, 'WAREHOUSE') AS stock_location,
            CASE
              WHEN mr.material_category = 'PVC' THEN COALESCE(pvc.warehouse_quantity, 0)
              ELSE COALESCE(ppa.warehouse_quantity, 0)
            END::int AS current_warehouse_balance,
            COALESCE(b_agg.packages, '[]'::json) AS packages
          FROM (
            SELECT *
            FROM material_receipts
            WHERE ${isManager}
            ORDER BY created_at DESC, id DESC
            LIMIT ${receiptsLimit}
          ) mr
          LEFT JOIN products p ON p.id = mr.product_id
          LEFT JOIN plastic_parts pp ON pp.id = mr.plastic_part_id
          LEFT JOIN stock_movements sm ON sm.receipt_id = mr.id
          LEFT JOIN pvc_agg pvc ON pvc.product_id = mr.product_id
          LEFT JOIN pp_agg ppa ON ppa.plastic_part_id = mr.plastic_part_id
          LEFT JOIN LATERAL (
            SELECT json_agg(b ORDER BY b.package_index ASC) AS packages
            FROM incoming_material_batches b
            WHERE b.receipt_id = mr.id
          ) b_agg ON true
          ORDER BY mr.created_at DESC, mr.id DESC
        ),
        movement_rows AS (
          SELECT
            sm.id,
            sm.stock_category,
            sm.stock_location,
            COALESCE(sm.source_location, mt.source_location) AS source_location,
            COALESCE(sm.destination_location, mt.destination_location) AS destination_location,
            sm.movement_type,
            sm.quantity,
            sm.product_id,
            sm.plastic_part_id,
            sm.reference_transaction_id,
            sm.receipt_id,
            sm.transfer_id,
            sm.wrapping_id,
            sm.adjustment_id,
            COALESCE(sm.reason, ia.reason) AS reason,
            sm.created_by,
            sm.created_at,
            p.reference AS product_reference,
            p.denomination AS product_denomination,
            p.color AS product_color,
            pp.code AS plastic_part_code,
            pp.name AS plastic_part_name,
            pp.drive_config AS plastic_part_drive_config,
            pp.side AS plastic_part_side,
            mr.supplier AS receipt_supplier,
            mr.notes AS receipt_notes,
            mt.notes AS transfer_notes,
            mr.delivery_date AS receipt_delivery_date,
            qr.serial_number AS qr_serial_number
          FROM (
            SELECT *
            FROM stock_movements
            WHERE ${isManager}
            ORDER BY created_at DESC, id DESC
            LIMIT ${movementsLimit}
          ) sm
          LEFT JOIN products p ON p.id = sm.product_id
          LEFT JOIN plastic_parts pp ON pp.id = sm.plastic_part_id
          LEFT JOIN material_receipts mr ON mr.id = sm.receipt_id
          LEFT JOIN material_transfers mt ON mt.id = sm.transfer_id
          LEFT JOIN inventory_adjustments ia ON ia.id = sm.adjustment_id
          LEFT JOIN production_entries pe ON pe.id = sm.reference_transaction_id
          LEFT JOIN qr_codes qr ON qr.id = pe.qr_code_id
          ORDER BY sm.created_at DESC, sm.id DESC
        )
      SELECT
        COALESCE((SELECT json_agg(r) FROM prod_rows r), '[]'::json) AS prod_rows,
        COALESCE((SELECT json_agg(r) FROM pp_rows r), '[]'::json) AS pp_rows,
        COALESCE((SELECT json_agg(r) FROM transfer_rows r), '[]'::json) AS transfer_rows,
        COALESCE((SELECT json_agg(r) FROM entry_rows r), '[]'::json) AS entry_rows,
        COALESCE((SELECT json_agg(r) FROM receipt_rows r), '[]'::json) AS receipt_rows,
        COALESCE((SELECT json_agg(r) FROM movement_rows r), '[]'::json) AS movement_rows
    `);
    return (((res as any).rows ?? res) as any[])[0] ?? {};
  };

  try {
    let snap = await executeSnapshotQuery();
    const rawProds: any[] = Array.isArray(snap.prod_rows) ? snap.prod_rows : [];
    const rawPps: any[] = Array.isArray(snap.pp_rows) ? snap.pp_rows : [];

    if (
      !executor &&
      ((rawProds.length === 0 && !catalogueInitialized) ||
        (rawPps.length === 0 && !plasticPartsInitialized))
    ) {
      if (rawProds.length === 0 && !catalogueInitialized) {
        await ensureCatalogueInitialized();
      }
      if (rawPps.length === 0 && !plasticPartsInitialized) {
        await ensurePlasticPartsSeeded();
      }
      snap = await executeSnapshotQuery();
    }

    const finalProds: any[] = Array.isArray(snap.prod_rows)
      ? snap.prod_rows
      : [];
    const finalPps: any[] = Array.isArray(snap.pp_rows) ? snap.pp_rows : [];
    if (finalProds.length > 0) catalogueInitialized = true;
    if (finalPps.length > 0) plasticPartsInitialized = true;

    const productsList: ProductWithStock[] = [];
    const pvcList: PvcProductWithStock[] = [];

    for (const r of finalProds) {
      const id = Number(r.id);
      const reference = String(r.reference);
      const denomination = String(r.denomination);
      const color = String(r.color);
      const imageUrl = String(r.image_url);
      const isActive = Boolean(r.is_active);
      const createdAt = new Date(r.created_at).toISOString();
      const updatedAt = new Date(r.updated_at).toISOString();

      productsList.push({
        id,
        reference,
        denomination,
        color,
        imageUrl,
        isActive,
        createdAt,
        updatedAt,
        stockBalance: Number(r.fp_stock_balance ?? 0),
        movementCount: Number(r.fp_movement_count ?? 0),
        generatedQrCount: Number(r.generated_qr_count ?? 0),
        usedQrCount: Number(r.used_qr_count ?? 0),
      });

      const parsed = parseProductDriveAndSide(denomination);
      pvcList.push({
        id,
        reference,
        denomination,
        color,
        imageUrl,
        isActive,
        createdAt,
        updatedAt,
        stockCategory: 'PVC',
        driveConfig: parsed.driveConfig,
        side: parsed.side,
        compatiblePlasticPartCode: parsed.compatiblePlasticPartCode,
        stockBalance: Number(r.pvc_stock_balance ?? 0),
        warehouseStockBalance: Number(r.pvc_warehouse_balance ?? 0),
        productionLineStockBalance: Number(r.pvc_line_balance ?? 0),
        movementCount: Number(r.pvc_movement_count ?? 0),
      });
    }

    const plasticPartsList: PlasticPartWithStock[] = finalPps.map((r) => ({
      id: Number(r.id),
      code: String(r.code),
      name: String(r.name),
      driveConfig: String(r.drive_config) as DriveConfig,
      side: String(r.side) as VehicleSide,
      isActive: Boolean(r.is_active),
      createdAt: new Date(r.created_at).toISOString(),
      stockCategory: 'PLASTIC_PART',
      stockBalance: Number(r.stock_balance ?? 0),
      warehouseStockBalance: Number(r.warehouse_balance ?? 0),
      productionLineStockBalance: Number(r.production_line_balance ?? 0),
      movementCount: Number(r.movement_count ?? 0),
    }));

    const rawTransfers: any[] = Array.isArray(snap.transfer_rows)
      ? snap.transfer_rows
      : [];
    const materialTransfersList = rawTransfers.map(mapMaterialTransferRow);

    const rawEntries: any[] =
      isManager && Array.isArray(snap.entry_rows) ? snap.entry_rows : [];
    const recentEntriesList: ProductionEntryRecord[] = rawEntries.map((r) => {
      let serialNumber: string | null = null;
      let operatorFaceA: string | null = null;
      let operatorFaceB: string | null = null;
      if (r.qr_metadata) {
        try {
          const parsed = JSON.parse(String(r.qr_metadata));
          serialNumber = parsed.serialNumber || null;
          operatorFaceA = parsed.operatorFaceA || null;
          operatorFaceB = parsed.operatorFaceB || null;
        } catch {
          serialNumber = null;
        }
      }
      const operatorIdStr = r.operator_id != null ? String(r.operator_id) : null;
      if (!operatorFaceA && operatorIdStr && operatorIdStr.includes('FACE A:')) {
        const matchA = operatorIdStr.match(/FACE A:\s*([^·|]+)/i);
        const matchB = operatorIdStr.match(/FACE B:\s*([^·|]+)/i);
        if (matchA) operatorFaceA = matchA[1].trim();
        if (matchB) operatorFaceB = matchB[1].trim();
      }
      const qrCodeStr = String(r.qr_code);
      if (!serialNumber && qrCodeStr.startsWith('POMOS|')) {
        const parts = qrCodeStr.split('|');
        if (parts.length >= 3) serialNumber = parts[2];
      }

      return {
        id: Number(r.id),
        productId: Number(r.product_id),
        qrCodeId: r.qr_code_id != null ? Number(r.qr_code_id) : null,
        reference: String(r.reference),
        denomination: String(r.denomination),
        color: String(r.color),
        imageUrl: String(r.image_url),
        qrCode: qrCodeStr,
        serialNumber,
        idempotencyKey: String(r.idempotency_key),
        quantity: Number(r.quantity),
        operatorId: operatorIdStr,
        operatorFaceA,
        operatorFaceB,
        status: String(r.status),
        createdAt: new Date(r.created_at).toISOString(),
        movementId: Number(r.movement_id),
        movementType: String(r.movement_type),
      };
    });

    const rawReceipts: any[] =
      isManager && Array.isArray(snap.receipt_rows) ? snap.receipt_rows : [];
    const materialReceiptsList: MaterialReceiptRecord[] = rawReceipts.map(
      (r) => {
        const warehouseBal = Number(r.current_warehouse_balance ?? 0);
        const rawPkgs = Array.isArray(r.packages) ? r.packages : [];
        const packages = rawPkgs.map(mapIncomingBatchRow);
        return {
          id: Number(r.id),
          idempotentReplay: false,
          idempotencyKey: String(r.idempotency_key),
          materialCategory: String(
            r.material_category
          ) as IncomingMaterialCategory,
          productId: r.product_id != null ? Number(r.product_id) : null,
          plasticPartId:
            r.plastic_part_id != null ? Number(r.plastic_part_id) : null,
          referenceCode: String(r.reference_code),
          referenceName: String(r.reference_name),
          quantity: Number(r.quantity),
          deliveryDate: String(r.delivery_date).slice(0, 10),
          supplier: r.supplier != null ? String(r.supplier) : null,
          notes: r.notes != null ? String(r.notes) : null,
          stockLocation: String(
            r.stock_location || 'WAREHOUSE'
          ) as StockLocation,
          createdBy: String(r.created_by),
          createdAt: new Date(r.created_at).toISOString(),
          movementId: Number(r.movement_id ?? 0),
          updatedStockBalance: warehouseBal,
          updatedWarehouseBalance: warehouseBal,
          packageCount: packages.length,
          packages,
        };
      }
    );

    const rawMovements: any[] =
      isManager && Array.isArray(snap.movement_rows) ? snap.movement_rows : [];
    const recentMovementsList = rawMovements.map(mapStockMovementHistoryRow);

    return {
      products: productsList,
      pvcStock: pvcList,
      plasticPartsStock: plasticPartsList,
      materialTransfers: materialTransfersList,
      recentEntries: recentEntriesList,
      materialReceipts: materialReceiptsList,
      recentMovements: recentMovementsList,
    };
  } catch (error) {
    console.error('Database query failed in getWorkspaceSnapshot:', error);
    throw new Error('Failed to load workspace snapshot.', { cause: error });
  }
}
