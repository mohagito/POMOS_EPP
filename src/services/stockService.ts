import {
  ApiErrorPayload,
  CreateMaterialReceiptBatchInput,
  CreateMaterialReceiptBatchResponse,
  CreateMaterialReceiptInput,
  CreateMaterialReceiptResponse,
  CreateMaterialTransferInput,
  CreateMaterialTransferResponse,
  ExecuteWrappingInput,
  ExecuteWrappingResponse,
  FinishedProductStockResponse,
  IncomingBatchTraceabilityResult,
  MaterialReceiptHistoryFilter,
  MaterialReceiptHistoryResponse,
  MaterialReceiptRecord,
  MaterialTransferHistoryFilter,
  MaterialTransferHistoryResponse,
  MaterialTransferRecord,
  PlasticPartStockResponse,
  PlasticPartWithStock,
  ProductionEntryRecord,
  ProductWithStock,
  PvcProductWithStock,
  PvcStockResponse,
  StockInventoryBatchResponse,
  StockInventoryItemUpdate,
  StockMovementHistoryFilter,
  StockMovementHistoryRecord,
  StockMovementHistoryResponse,
  SubmitBatchInventoryAdjustmentsInput,
  SubmitInventoryAdjustmentInput,
} from '../types/index.ts';

export class ApiRequestError extends Error implements ApiErrorPayload {
  readonly error: string;
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.error = message;
    this.status = status;
    this.code = code;
  }
}

export function buildAuthHeaders(token?: string | null): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function parseApiJson<T>(
  res: Response,
  fallbackMessage: string
): Promise<T> {
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const message =
      typeof data?.error === 'string' && data.error.trim()
        ? data.error.trim()
        : fallbackMessage;
    const code =
      typeof data?.code === 'string' && data.code.trim()
        ? data.code.trim()
        : undefined;
    throw new ApiRequestError(message, res.status, code);
  }

  if (data === null) {
    throw new ApiRequestError(
      'Received an empty or invalid JSON response from server.',
      res.status,
      'INVALID_JSON_RESPONSE'
    );
  }

  return data as T;
}

/**
 * Generates a UUID v4 idempotency key using crypto.randomUUID() where supported,
 * with a fallback to crypto.getRandomValues().
 *
 * Callers must generate one key per logical user operation and reuse that key
 * if the same logical submission is retried. Never generate keys automatically
 * inside low-level fetch retry loops.
 */
export function generateIdempotencyKey(prefix?: string): string {
  let uuid: string;
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    uuid = globalThis.crypto.randomUUID();
  } else if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    uuid = `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
      .slice(6, 8)
      .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
  } else {
    uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
      const r = (Math.random() * 16) | 0;
      const v = ch === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  const cleanPrefix = prefix ? prefix.trim().replace(/[^a-zA-Z0-9_-]/g, '') : '';
  return cleanPrefix ? `${cleanPrefix}_${uuid}` : uuid;
}

/**
 * Helper to manage a single idempotency key across retries of the same logical submission.
 * - `getKey()` returns the active key (generating one lazily on first access).
 * - `resetKey()` clears the key so the next logical operation gets a fresh UUID v4.
 */
export function createIdempotencyKeyHolder(prefix?: string) {
  let currentKey: string | null = null;
  return {
    getKey(): string {
      if (!currentKey) {
        currentKey = generateIdempotencyKey(prefix);
      }
      return currentKey;
    },
    resetKey(): string {
      currentKey = generateIdempotencyKey(prefix);
      return currentKey;
    },
    clear(): void {
      currentKey = null;
    },
  };
}

export async function fetchPvcStock(
  token?: string | null,
  location?: 'WAREHOUSE' | 'PRODUCTION_LINE'
): Promise<PvcProductWithStock[]> {
  const query = location
    ? `?location=${encodeURIComponent(location)}`
    : '';
  const res = await fetch(`/api/stock/pvc${query}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const data = await parseApiJson<PvcStockResponse>(
    res,
    'Failed to load PVC stock balances.'
  );
  return data.items;
}

export async function fetchPlasticPartsStock(
  token?: string | null,
  location?: 'WAREHOUSE' | 'PRODUCTION_LINE'
): Promise<PlasticPartWithStock[]> {
  const query = location
    ? `?location=${encodeURIComponent(location)}`
    : '';
  const res = await fetch(`/api/stock/plastic-parts${query}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const data = await parseApiJson<PlasticPartStockResponse>(
    res,
    'Failed to load Plastic Part stock balances.'
  );
  return data.items;
}

export async function fetchFinishedProductStock(
  token?: string | null
): Promise<ProductWithStock[]> {
  const res = await fetch('/api/stock/finished-products', {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const data = await parseApiJson<FinishedProductStockResponse>(
    res,
    'Failed to load Finished Product stock balances.'
  );
  return data.items;
}

export interface WorkspaceSnapshotResponse {
  products: ProductWithStock[];
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  materialTransfers: MaterialTransferRecord[];
  recentEntries: ProductionEntryRecord[];
  materialReceipts: MaterialReceiptRecord[];
  recentMovements: StockMovementHistoryRecord[];
}

export async function fetchWorkspaceSnapshot(
  token?: string | null,
  options?: {
    transfersLimit?: number;
    entriesLimit?: number;
    receiptsLimit?: number;
    movementsLimit?: number;
  }
): Promise<WorkspaceSnapshotResponse> {
  const search = new URLSearchParams();
  if (options?.transfersLimit !== undefined) {
    search.set('transfersLimit', String(options.transfersLimit));
  }
  if (options?.entriesLimit !== undefined) {
    search.set('entriesLimit', String(options.entriesLimit));
  }
  if (options?.receiptsLimit !== undefined) {
    search.set('receiptsLimit', String(options.receiptsLimit));
  }
  if (options?.movementsLimit !== undefined) {
    search.set('movementsLimit', String(options.movementsLimit));
  }
  const query = search.toString();
  const res = await fetch(`/api/workspace/snapshot${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  return parseApiJson<WorkspaceSnapshotResponse>(
    res,
    'Unable to synchronize with production database.'
  );
}

export async function createMaterialReceipt(
  input: CreateMaterialReceiptInput,
  token?: string | null
): Promise<CreateMaterialReceiptResponse> {
  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new ApiRequestError(
      'Idempotency key is required for material receipt submissions.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const payload: CreateMaterialReceiptInput = {
    materialCategory: input.materialCategory,
    productId: input.productId ?? undefined,
    plasticPartId: input.plasticPartId ?? undefined,
    reference: input.reference ?? input.code ?? undefined,
    quantity: input.quantity,
    deliveryDate: input.deliveryDate,
    supplier: input.supplier ?? null,
    notes: input.notes ?? null,
    idempotencyKey,
  };

  const res = await fetch('/api/materials/receipts', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify(payload),
  });

  return parseApiJson<CreateMaterialReceiptResponse>(
    res,
    'Failed to register incoming material receipt.'
  );
}

export async function createMaterialReceiptBatch(
  input: CreateMaterialReceiptBatchInput,
  token?: string | null
): Promise<CreateMaterialReceiptBatchResponse> {
  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new ApiRequestError(
      'Idempotency key is required for multi-item receipt submissions.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const res = await fetch('/api/materials/receipts/batch', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify({
      items: input.items,
      deliveryDate: input.deliveryDate,
      supplier: input.supplier ?? null,
      notes: input.notes ?? null,
      idempotencyKey,
    }),
  });

  return parseApiJson<CreateMaterialReceiptBatchResponse>(
    res,
    'Failed to register incoming material receipts.'
  );
}

export async function fetchMaterialReceipts(
  filters?: MaterialReceiptHistoryFilter,
  token?: string | null
): Promise<MaterialReceiptRecord[]> {
  const search = new URLSearchParams();
  if (filters?.materialCategory) {
    search.set('materialCategory', filters.materialCategory);
  }
  if (filters?.productId !== undefined && filters?.productId !== null) {
    search.set('productId', String(filters.productId));
  }
  if (filters?.plasticPartId !== undefined && filters?.plasticPartId !== null) {
    search.set('plasticPartId', String(filters.plasticPartId));
  }
  if (filters?.reference && filters.reference.trim()) {
    search.set('reference', filters.reference.trim());
  }
  if (filters?.fromDate && filters.fromDate.trim()) {
    search.set('fromDate', filters.fromDate.trim());
  }
  if (filters?.toDate && filters.toDate.trim()) {
    search.set('toDate', filters.toDate.trim());
  }
  if (filters?.limit !== undefined && filters?.limit !== null) {
    search.set('limit', String(filters.limit));
  }

  const query = search.toString();
  const res = await fetch(`/api/materials/receipts${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });

  const data = await parseApiJson<MaterialReceiptHistoryResponse>(
    res,
    'Failed to retrieve material receipts.'
  );
  return data.receipts;
}

export async function identifyIncomingMaterialBatch(
  qrOrBatchCode: string,
  token?: string | null
): Promise<IncomingBatchTraceabilityResult> {
  const cleanCode = String(qrOrBatchCode || '').trim();
  if (!cleanCode) {
    throw new ApiRequestError(
      'Enter or scan an incoming batch QR code.',
      400,
      'EMPTY_BATCH_CODE'
    );
  }

  const res = await fetch('/api/materials/batches/identify', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify({ batchCode: cleanCode }),
  });

  return parseApiJson<IncomingBatchTraceabilityResult>(
    res,
    'Incoming material batch QR code not found.'
  );
}

export async function executeMaterialTransfer(
  input: CreateMaterialTransferInput,
  token?: string | null
): Promise<CreateMaterialTransferResponse> {
  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new ApiRequestError(
      'Idempotency key is required for material transfers.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const payload: CreateMaterialTransferInput = {
    materialCategory: input.materialCategory,
    productId: input.productId ?? undefined,
    plasticPartId: input.plasticPartId ?? undefined,
    reference: input.reference ?? input.code ?? undefined,
    quantity: input.quantity,
    notes: input.notes ?? null,
    idempotencyKey,
  };

  const res = await fetch('/api/transfers', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify(payload),
  });

  return parseApiJson<CreateMaterialTransferResponse>(
    res,
    'Failed to record material transfer.'
  );
}

export async function fetchMaterialTransfers(
  filters?: MaterialTransferHistoryFilter,
  token?: string | null
): Promise<MaterialTransferRecord[]> {
  const search = new URLSearchParams();
  if (filters?.materialCategory) {
    search.set('materialCategory', filters.materialCategory);
  }
  if (filters?.productId !== undefined && filters?.productId !== null) {
    search.set('productId', String(filters.productId));
  }
  if (filters?.plasticPartId !== undefined && filters?.plasticPartId !== null) {
    search.set('plasticPartId', String(filters.plasticPartId));
  }
  if (filters?.reference && filters.reference.trim()) {
    search.set('reference', filters.reference.trim());
  }
  if (filters?.fromDate && filters.fromDate.trim()) {
    search.set('fromDate', filters.fromDate.trim());
  }
  if (filters?.toDate && filters.toDate.trim()) {
    search.set('toDate', filters.toDate.trim());
  }
  if (filters?.limit !== undefined && filters?.limit !== null) {
    search.set('limit', String(filters.limit));
  }

  const query = search.toString();
  const res = await fetch(`/api/transfers${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });

  const data = await parseApiJson<MaterialTransferHistoryResponse>(
    res,
    'Failed to load material transfer history.'
  );
  return data.transfers;
}

export async function executeWrapping(
  input: ExecuteWrappingInput,
  token?: string | null
): Promise<ExecuteWrappingResponse> {
  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new ApiRequestError(
      'Idempotency key is required for wrapping operations.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const payload: ExecuteWrappingInput = {
    productId: input.productId ?? input.finishedProductId ?? undefined,
    productReference:
      input.productReference ?? input.finishedProductReference ?? undefined,
    plasticPartId: input.plasticPartId ?? undefined,
    plasticPartCode:
      input.plasticPartCode ?? input.plasticPartReference ?? undefined,
    quantity: input.quantity,
    idempotencyKey,
    ...(input.simulateFailure !== undefined
      ? { simulateFailure: Boolean(input.simulateFailure) }
      : {}),
  };

  const res = await fetch('/api/wrapping', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify(payload),
  });

  return parseApiJson<ExecuteWrappingResponse>(
    res,
    'Failed to record wrapping operation.'
  );
}

export async function submitInventoryAdjustment(
  input: SubmitInventoryAdjustmentInput,
  token?: string | null
): Promise<StockInventoryBatchResponse> {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) {
    throw new ApiRequestError(
      'A non-empty reason is required for inventory adjustments.',
      400,
      'MISSING_ADJUSTMENT_REASON'
    );
  }

  const idempotencyKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  if (!idempotencyKey) {
    throw new ApiRequestError(
      'Idempotency key is required for inventory adjustments.',
      400,
      'INVALID_IDEMPOTENCY_KEY'
    );
  }

  const payload: SubmitInventoryAdjustmentInput = {
    stockCategory: input.stockCategory,
    productId: input.productId ?? undefined,
    plasticPartId: input.plasticPartId ?? undefined,
    reference: input.reference ?? input.code ?? undefined,
    newQuantity: input.newQuantity ?? input.newBalance,
    newBalance: input.newBalance ?? input.newQuantity,
    deltaQuantity: input.deltaQuantity,
    reason,
    idempotencyKey,
  };

  const res = await fetch('/api/stock/adjustments', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify(payload),
  });

  return parseApiJson<StockInventoryBatchResponse>(
    res,
    'Failed to record inventory adjustment.'
  );
}

export async function submitBatchInventoryAdjustments(
  input: SubmitBatchInventoryAdjustmentsInput,
  token?: string | null
): Promise<StockInventoryBatchResponse> {
  if (!Array.isArray(input.updates) || input.updates.length === 0) {
    throw new ApiRequestError(
      'No stock quantity updates provided.',
      400,
      'EMPTY_INVENTORY_UPDATES'
    );
  }

  const topReason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const batchKey =
    typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';

  const normalizedUpdates: StockInventoryItemUpdate[] = input.updates.map(
    (item, idx) => {
      const itemReason =
        typeof item.reason === 'string' && item.reason.trim()
          ? item.reason.trim()
          : topReason;

      if (!itemReason) {
        throw new ApiRequestError(
          'A non-empty reason is required for stock adjustments.',
          400,
          'MISSING_ADJUSTMENT_REASON'
        );
      }

      const itemIdempotencyKey =
        typeof item.idempotencyKey === 'string' && item.idempotencyKey.trim()
          ? item.idempotencyKey.trim()
          : batchKey
          ? input.updates.length === 1
            ? batchKey
            : `${batchKey}_${idx}`
          : undefined;

      return {
        ...item,
        stockCategory:
          item.stockCategory ?? input.stockCategory ?? 'FINISHED_PRODUCT',
        reason: itemReason,
        ...(itemIdempotencyKey ? { idempotencyKey: itemIdempotencyKey } : {}),
      };
    }
  );

  const res = await fetch('/api/stock/inventory', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify({
      updates: normalizedUpdates,
      reason: topReason,
      ...(input.stockCategory ? { stockCategory: input.stockCategory } : {}),
    }),
  });

  return parseApiJson<StockInventoryBatchResponse>(
    res,
    'Failed to update stock inventory.'
  );
}

export async function fetchStockMovementHistory(
  filters?: StockMovementHistoryFilter,
  token?: string | null
): Promise<StockMovementHistoryRecord[]> {
  const search = new URLSearchParams();
  if (filters?.stockCategory) {
    search.set('stockCategory', filters.stockCategory);
  }
  if (filters?.stockLocation) {
    search.set('stockLocation', filters.stockLocation);
  }
  if (filters?.reference && filters.reference.trim()) {
    search.set('reference', filters.reference.trim());
  }
  if (filters?.productId !== undefined && filters?.productId !== null) {
    search.set('productId', String(filters.productId));
  }
  if (filters?.plasticPartId !== undefined && filters?.plasticPartId !== null) {
    search.set('plasticPartId', String(filters.plasticPartId));
  }
  if (filters?.movementType) {
    search.set('movementType', filters.movementType);
  }
  if (filters?.transactionType) {
    search.set('transactionType', filters.transactionType);
  }
  if (filters?.fromDate && filters.fromDate.trim()) {
    search.set('fromDate', filters.fromDate.trim());
  }
  if (filters?.toDate && filters.toDate.trim()) {
    search.set('toDate', filters.toDate.trim());
  }
  if (filters?.limit !== undefined && filters?.limit !== null) {
    search.set('limit', String(filters.limit));
  }

  const query = search.toString();
  const res = await fetch(`/api/stock/movements${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });

  const data = await parseApiJson<StockMovementHistoryResponse>(
    res,
    'Failed to load stock movement history.'
  );
  return data.movements;
}
