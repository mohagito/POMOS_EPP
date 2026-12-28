export type AccountRole = 'OPERATOR' | 'MANAGER';

export type WorkspaceSection =
  | 'dashboard'
  | 'produce'
  | 'transfer'
  | 'receive'
  | 'stock'
  | 'traceability';

export type QrLifecycleStatus = 'GENERATED' | 'USED' | 'VOID';

export interface Product {
  id: number;
  reference: string;
  denomination: string;
  color: string;
  imageUrl: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductWithStock extends Product {
  stockBalance: number;
  movementCount: number;
  generatedQrCount?: number;
  usedQrCount?: number;
  stockCategory?: 'FINISHED_PRODUCT';
  code?: string;
  name?: string;
  availableQuantity?: number;
}

export interface QrCodeRecord {
  id: number;
  uniqueToken: string;
  productId: number;
  reference: string;
  denomination: string;
  color: string;
  imageUrl: string;
  serialNumber: string;
  status: QrLifecycleStatus;
  createdAt: string;
  usedAt: string | null;
  voidedAt: string | null;
}

export interface QrIdentificationResponse {
  valid: boolean;
  code?:
    | 'VALID_UNUSED'
    | 'EMPTY_QR'
    | 'INVALID_QR_FORMAT'
    | 'QR_NOT_FOUND'
    | 'QR_ALREADY_USED'
    | 'QR_VOIDED'
    | 'PRODUCT_INACTIVE';
  error?: string;
  qrRecord?: QrCodeRecord;
  product?: ProductWithStock;
  quantity: 1;
}

export interface ApproveQrProductionRequest {
  qrToken: string;
  idempotencyKey: string;
  simulateFailure?: boolean;
}

export interface ApproveQrProductionResponse {
  success: boolean;
  idempotentReplay: boolean;
  entry: {
    id: number;
    productId: number;
    qrCodeId: number | null;
    qrCode: string;
    quantity: number;
    status: string;
    createdAt: string;
  };
  movement: {
    id: number;
    productId: number;
    movementType: string;
    quantity: number;
    referenceTransactionId: number;
    createdAt: string;
  };
  qrRecord: QrCodeRecord;
  product: ProductWithStock;
}

export interface ProductionEntryRecord {
  id: number;
  productId: number;
  qrCodeId: number | null;
  reference: string;
  denomination: string;
  color: string;
  imageUrl: string;
  qrCode: string;
  serialNumber: string | null;
  idempotencyKey: string;
  quantity: number;
  operatorId: string | null;
  operatorFaceA?: string | null;
  operatorFaceB?: string | null;
  status: string;
  createdAt: string;
  movementId: number;
  movementType: string;
}

export interface GenerateQrBatchRequest {
  productId: number;
  count: number;
}

export interface GenerateQrBatchResponse {
  success: boolean;
  generatedCount: number;
  labels: QrCodeRecord[];
}

export interface CatalogueImportItem {
  reference: string;
  denomination: string;
  color: string;
  imageUrl: string;
}

export interface CatalogueSyncResult {
  success: boolean;
  totalProcessed: number;
  insertedOrUpdated: number;
  products: ProductWithStock[];
}

export interface StockInventoryItemUpdate {
  stockCategory?: StockCategory;
  productId?: number;
  plasticPartId?: number;
  reference?: string;
  newQuantity: number;
  reason?: string;
  idempotencyKey?: string;
}

export interface StockInventoryBatchResponse {
  success: boolean;
  idempotentReplay?: boolean;
  updatedCount: number;
  adjustmentId?: number | null;
  adjustment?: InventoryAdjustmentRecord | null;
  movement?: {
    id: number;
    stockCategory: StockCategory;
    movementType: 'POSITIVE_ADJUSTMENT' | 'NEGATIVE_ADJUSTMENT';
    productId: number | null;
    plasticPartId: number | null;
    referenceCode: string;
    quantity: number;
    previousBalance: number;
    newBalance: number;
    adjustmentId: number;
    reason: string;
    createdBy: string;
    createdAt: string;
  } | null;
  adjustments?: InventoryAdjustmentRecord[];
  products: ProductWithStock[];
}

export type StockCategory = 'PVC' | 'PLASTIC_PART' | 'FINISHED_PRODUCT';

export type StockLocation = 'WAREHOUSE' | 'PRODUCTION_LINE' | 'FINISHED_GOODS';

export type IncomingMaterialCategory = 'PVC' | 'PLASTIC_PART';

export type DriveConfig = 'LHD' | 'RHD';

export type VehicleSide = 'DRIVER' | 'PASSENGER';

export type StockMovementType =
  | 'PRODUCTION_IN'
  | 'PVC_RECEIPT'
  | 'PLASTIC_PART_RECEIPT'
  | 'WAREHOUSE_TO_LINE_TRANSFER'
  | 'PVC_CONSUMPTION'
  | 'PLASTIC_PART_CONSUMPTION'
  | 'FINISHED_PRODUCT_CREATION'
  | 'POSITIVE_ADJUSTMENT'
  | 'NEGATIVE_ADJUSTMENT'
  | 'INVENTORY_ADJUSTMENT';

export type StockTransactionType =
  | 'RECEIPT'
  | 'TRANSFER'
  | 'WRAPPING'
  | 'ADJUSTMENT'
  | 'PRODUCTION'
  | 'LEGACY_ADJUSTMENT';

export interface AuthenticatedDomainActor {
  uid?: string;
  email: string;
  role: AccountRole;
}

export interface PvcProductWithStock extends Product {
  stockCategory: 'PVC';
  driveConfig: DriveConfig;
  side: VehicleSide;
  compatiblePlasticPartCode: string;
  stockBalance: number;
  warehouseStockBalance?: number;
  productionLineStockBalance?: number;
  stockLocation?: StockLocation;
  movementCount: number;
  code?: string;
  name?: string;
  availableQuantity?: number;
}

export interface PlasticPartWithStock {
  id: number;
  code: string;
  name: string;
  driveConfig: DriveConfig;
  side: VehicleSide;
  isActive: boolean;
  createdAt: string;
  stockCategory: 'PLASTIC_PART';
  stockBalance: number;
  warehouseStockBalance?: number;
  productionLineStockBalance?: number;
  stockLocation?: StockLocation;
  movementCount: number;
  reference?: string;
  availableQuantity?: number;
}

export interface IncomingMaterialBatchRecord {
  id: number;
  batchCode: string;
  qrPayload: string;
  receiptId: number;
  materialCategory: IncomingMaterialCategory;
  productId: number | null;
  plasticPartId: number | null;
  referenceCode: string;
  referenceName: string;
  packageIndex: number;
  totalPackages: number;
  packageQuantity: number;
  deliveryDate: string;
  createdAt: string;
}

export interface IncomingBatchTraceabilityResult {
  found: boolean;
  batch: IncomingMaterialBatchRecord;
  receipt: {
    id: number;
    materialCategory: IncomingMaterialCategory;
    referenceCode: string;
    referenceName: string;
    quantity: number;
    deliveryDate: string;
    supplier: string | null;
    notes: string | null;
    createdBy: string;
    createdAt: string;
    packageCount: number;
  };
  currentStock: {
    warehouseBalance: number;
    productionLineBalance: number;
    totalMaterialBalance: number;
  };
  transfers: MaterialTransferRecord[];
  movements: StockMovementHistoryRecord[];
}

export interface MaterialReceiptRecord {
  id: number;
  idempotentReplay?: boolean;
  idempotencyKey: string;
  materialCategory: IncomingMaterialCategory;
  productId: number | null;
  plasticPartId: number | null;
  referenceCode: string;
  referenceName?: string;
  quantity: number;
  deliveryDate: string;
  supplier: string | null;
  notes?: string | null;
  stockLocation?: StockLocation;
  createdBy: string;
  createdAt: string;
  movementId: number;
  updatedStockBalance: number;
  updatedWarehouseBalance?: number;
  packageCount?: number;
  packages?: IncomingMaterialBatchRecord[];
}

export interface WrappingMovementSummary {
  id: number;
  stockCategory: StockCategory;
  productId: number | null;
  plasticPartId: number | null;
  movementType:
    | 'PVC_CONSUMPTION'
    | 'PLASTIC_PART_CONSUMPTION'
    | 'FINISHED_PRODUCT_CREATION';
  quantity: number;
  wrappingId: number;
  createdAt: string;
}

export interface WrappingOperationRecord {
  id: number;
  idempotentReplay?: boolean;
  idempotencyKey: string;
  productId: number;
  productReference: string;
  productDenomination: string;
  productColor: string;
  plasticPartId: number;
  plasticPartCode: string;
  plasticPartName: string;
  driveConfig: DriveConfig;
  side: VehicleSide;
  quantity: number;
  createdBy: string;
  createdAt: string;
  movements: WrappingMovementSummary[];
  updatedBalances: {
    pvcStockBalance: number;
    plasticPartStockBalance: number;
    finishedProductStockBalance: number;
  };
}

export interface InventoryAdjustmentRecord {
  id: number;
  idempotentReplay?: boolean;
  idempotencyKey: string;
  stockCategory: StockCategory;
  productId: number | null;
  plasticPartId: number | null;
  referenceCode: string;
  previousBalance: number;
  newBalance: number;
  deltaQuantity: number;
  reason: string;
  createdBy: string;
  createdAt: string;
  movementId: number;
  movementType: 'POSITIVE_ADJUSTMENT' | 'NEGATIVE_ADJUSTMENT';
}

export interface StockMovementHistoryRecord {
  id: number;
  stockCategory: StockCategory;
  stockLocation?: StockLocation;
  sourceLocation?: StockLocation | null;
  destinationLocation?: StockLocation | null;
  movementType: StockMovementType;
  transactionType: StockTransactionType;
  quantity: number;
  productId: number | null;
  plasticPartId: number | null;
  referenceCode: string;
  referenceName: string;
  color: string | null;
  driveConfig: DriveConfig | null;
  side: VehicleSide | null;
  referenceTransactionId: number | null;
  receiptId: number | null;
  transferId?: number | null;
  wrappingId: number | null;
  adjustmentId: number | null;
  reason: string | null;
  supplier: string | null;
  notes?: string | null;
  deliveryDate: string | null;
  serialNumber: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface StockMovementHistoryFilter {
  stockCategory?: StockCategory;
  stockLocation?: StockLocation;
  reference?: string;
  productId?: number;
  plasticPartId?: number;
  movementType?: StockMovementType;
  transactionType?: StockTransactionType;
  fromDate?: string;
  toDate?: string;
  limit?: number;
}

export interface ApiErrorPayload {
  error: string;
  code?: string;
  status?: number;
}

export interface PvcStockResponse {
  stockCategory: 'PVC';
  items: PvcProductWithStock[];
  pvcStock: PvcProductWithStock[];
}

export interface PlasticPartStockResponse {
  stockCategory: 'PLASTIC_PART';
  items: PlasticPartWithStock[];
  plasticParts: PlasticPartWithStock[];
}

export interface FinishedProductStockResponse {
  stockCategory: 'FINISHED_PRODUCT';
  items: ProductWithStock[];
  products: ProductWithStock[];
}

export interface CreateMaterialReceiptInput {
  materialCategory: IncomingMaterialCategory;
  productId?: number | null;
  plasticPartId?: number | null;
  reference?: string | null;
  code?: string | null;
  quantity: number;
  deliveryDate: string;
  supplier?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

export interface CreateMaterialReceiptResponse {
  success: boolean;
  idempotentReplay: boolean;
  receipt: MaterialReceiptRecord;
}

export interface BatchReceiptLineItemInput {
  materialCategory: IncomingMaterialCategory;
  productId?: number | null;
  plasticPartId?: number | null;
  reference?: string | null;
  quantity: number;
}

export interface CreateMaterialReceiptBatchInput {
  items: BatchReceiptLineItemInput[];
  deliveryDate: string;
  supplier?: string | null;
  notes?: string | null;
  idempotencyKey: string;
}

export interface CreateMaterialReceiptBatchResponse {
  success: boolean;
  idempotentReplay: boolean;
  receipts: MaterialReceiptRecord[];
  packages: IncomingMaterialBatchRecord[];
  totalQuantity: number;
}

export interface MaterialReceiptHistoryFilter {
  materialCategory?: IncomingMaterialCategory;
  productId?: number;
  plasticPartId?: number;
  reference?: string;
  fromDate?: string;
  toDate?: string;
  limit?: number;
}

export interface MaterialReceiptHistoryResponse {
  receipts: MaterialReceiptRecord[];
  count: number;
}

export interface ExecuteWrappingInput {
  productId?: number | null;
  finishedProductId?: number | null;
  productReference?: string | null;
  finishedProductReference?: string | null;
  plasticPartId?: number | null;
  plasticPartCode?: string | null;
  plasticPartReference?: string | null;
  quantity: number;
  idempotencyKey: string;
  simulateFailure?: boolean;
}

export interface ExecuteWrappingResponse {
  success: boolean;
  idempotentReplay: boolean;
  wrappingOperationId: number;
  finishedProductReference: {
    id: number;
    reference: string;
    denomination: string;
    color: string;
    driveConfig: DriveConfig;
    side: VehicleSide;
  };
  plasticPartReference: {
    id: number;
    code: string;
    name: string;
    driveConfig: DriveConfig;
    side: VehicleSide;
  };
  quantityWrapped: number;
  pvcQuantityConsumed: number;
  plasticPartQuantityConsumed: number;
  finishedProductQuantityCreated: number;
  resultingBalances: {
    pvcStockBalance: number;
    plasticPartStockBalance: number;
    finishedProductStockBalance: number;
  };
  operation: WrappingOperationRecord;
}

export interface SubmitInventoryAdjustmentInput {
  stockCategory: StockCategory;
  productId?: number | null;
  plasticPartId?: number | null;
  reference?: string | null;
  code?: string | null;
  newQuantity?: number;
  newBalance?: number;
  deltaQuantity?: number;
  reason: string;
  idempotencyKey: string;
}

export interface SubmitBatchInventoryAdjustmentsInput {
  updates: StockInventoryItemUpdate[];
  reason: string;
  stockCategory?: StockCategory;
  idempotencyKey?: string;
}

export interface StockMovementHistoryResponse {
  movements: StockMovementHistoryRecord[];
  count: number;
}

export interface MaterialTransferRecord {
  id: number;
  idempotentReplay?: boolean;
  idempotencyKey: string;
  materialCategory: IncomingMaterialCategory;
  productId: number | null;
  plasticPartId: number | null;
  referenceCode: string;
  referenceName: string;
  quantity: number;
  sourceLocation: StockLocation;
  destinationLocation: StockLocation;
  notes: string | null;
  createdBy: string;
  createdAt: string;
  movementId: number;
  movementType: 'WAREHOUSE_TO_LINE_TRANSFER';
  updatedWarehouseBalance: number;
  updatedProductionLineBalance: number;
}

export interface CreateMaterialTransferInput {
  materialCategory: IncomingMaterialCategory;
  productId?: number | null;
  plasticPartId?: number | null;
  reference?: string | null;
  code?: string | null;
  quantity: number;
  notes?: string | null;
  idempotencyKey: string;
}

export interface CreateMaterialTransferResponse {
  success: boolean;
  idempotentReplay: boolean;
  transfer: MaterialTransferRecord;
}

export interface MaterialTransferHistoryFilter {
  materialCategory?: IncomingMaterialCategory;
  productId?: number;
  plasticPartId?: number;
  reference?: string;
  fromDate?: string;
  toDate?: string;
  limit?: number;
}

export interface MaterialTransferHistoryResponse {
  transfers: MaterialTransferRecord[];
  count: number;
}

export interface DirectProductionMaterialBalances {
  pvcProductId: number;
  pvcReference: string;
  pvcProductionLineBalance: number;
  pvcWarehouseBalance: number;
  pvcTotalBalance: number;
  plasticPartId: number;
  plasticPartCode: string;
  plasticPartName: string;
  plasticPartProductionLineBalance: number;
  plasticPartWarehouseBalance: number;
  plasticPartTotalBalance: number;
  finishedProductBalance: number;
}

export interface DirectProductionResult {
  success: boolean;
  idempotentReplay: boolean;
  product: ProductWithStock;
  entry: ProductionEntryRecord;
  qrRecord: QrCodeRecord;
  updatedMaterialBalances: DirectProductionMaterialBalances;
}
