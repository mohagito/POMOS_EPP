import {
  CatalogueImportItem,
  CatalogueSyncResult,
  ProductWithStock,
  StockCategory,
  StockInventoryBatchResponse,
  StockInventoryItemUpdate,
} from '../types/index.ts';
import {
  buildAuthHeaders,
  parseApiJson,
  submitBatchInventoryAdjustments,
} from './stockService.ts';

export interface UpdateStockInventoryOptions {
  reason?: string;
  stockCategory?: StockCategory;
  idempotencyKey?: string;
}

export async function fetchAllProductsWithStock(
  token?: string | null
): Promise<ProductWithStock[]> {
  const res = await fetch('/api/products', {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const data = await parseApiJson<{ products: ProductWithStock[] }>(
    res,
    'Failed to load product catalogue.'
  );
  return data.products;
}

export async function lookupProductByReference(
  reference: string,
  token?: string | null
): Promise<ProductWithStock> {
  const encoded = encodeURIComponent(reference.trim());
  const res = await fetch(`/api/products/by-reference/${encoded}`, {
    method: 'GET',
    headers: buildAuthHeaders(token),
  });
  const data = await parseApiJson<{ product: ProductWithStock }>(
    res,
    `Unknown product reference: ${reference}`
  );
  return data.product;
}

export async function syncProductCatalogue(
  items?: CatalogueImportItem[],
  token?: string | null
): Promise<CatalogueSyncResult> {
  const res = await fetch('/api/catalogue/sync', {
    method: 'POST',
    headers: buildAuthHeaders(token),
    body: JSON.stringify(items ? { items } : {}),
  });
  return parseApiJson<CatalogueSyncResult>(
    res,
    'Catalogue synchronization failed.'
  );
}

export async function updateStockInventory(
  updates: StockInventoryItemUpdate[],
  token?: string | null,
  reasonOrOptions?: string | UpdateStockInventoryOptions
): Promise<StockInventoryBatchResponse> {
  const options: UpdateStockInventoryOptions =
    typeof reasonOrOptions === 'string'
      ? { reason: reasonOrOptions }
      : reasonOrOptions ?? {};

  return submitBatchInventoryAdjustments(
    {
      updates,
      reason: options.reason ?? '',
      stockCategory: options.stockCategory,
      idempotencyKey: options.idempotencyKey,
    },
    token
  );
}


