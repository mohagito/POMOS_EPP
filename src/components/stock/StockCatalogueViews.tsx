import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Minus,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  DriveConfig,
  IncomingMaterialCategory,
  InventoryAdjustmentRecord,
  PlasticPartWithStock,
  ProductWithStock,
  PvcProductWithStock,
  StockCategory,
  StockInventoryItemUpdate,
  StockMovementHistoryFilter,
  StockMovementHistoryRecord,
  StockTransactionType,
} from '../../types/index.ts';
import {
  fetchStockMovementHistory,
  generateIdempotencyKey,
} from '../../services/stockService.ts';

export type StockStageTab = 'S1' | 'S2' | 'S3';

export interface InventorySaveOutcome {
  success: boolean;
  error?: string;
  code?: string;
  adjustments?: InventoryAdjustmentRecord[];
  updatedCount?: number;
}

interface StockStageViewProps {
  products: ProductWithStock[];
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  isLoading: boolean;
  isManager: boolean;
  isSavingInventory: boolean;
  isSyncingCatalogue: boolean;
  initialStage?: StockStageTab;
  initialSearchSeed?: { query: string; seq: number } | null;
  onStageChange?: (stage: StockStageTab) => void;
  onRefresh: () => void;
  onGoToTransfer: (target: {
    category: IncomingMaterialCategory;
    productId?: number | null;
    plasticPartId?: number | null;
  }) => void;
  onGoToReceive?: () => void;
  onSyncCatalogue?: () => void;
  onSaveInventory?: (
    updates: StockInventoryItemUpdate[],
    reason: string,
    idempotencyKey: string
  ) => Promise<InventorySaveOutcome>;
}

interface AdjustModalTarget {
  stockCategory: StockCategory;
  id: number;
  referenceCode: string;
  name: string;
  currentQuantity: number;
  s2LineQuantity?: number;
}

const ADJUST_REASON_PRESETS = [
  'Physical stock count',
  'Damaged material write-off',
  'Audit correction',
];

function getS1Qty(item: {
  warehouseStockBalance?: number;
  stockBalance: number;
}): number {
  return item.warehouseStockBalance ?? item.stockBalance;
}

function getS2Qty(item: { productionLineStockBalance?: number }): number {
  return item.productionLineStockBalance ?? 0;
}

export const StockStageView: React.FC<StockStageViewProps> = ({
  products,
  pvcStock,
  plasticPartsStock,
  isLoading,
  isManager,
  isSavingInventory,
  isSyncingCatalogue,
  initialStage = 'S1',
  initialSearchSeed = null,
  onStageChange,
  onRefresh,
  onGoToTransfer,
  onGoToReceive,
  onSyncCatalogue,
  onSaveInventory,
}) => {
  const [stageTab, setStageTab] = useState<StockStageTab>(initialStage);
  const [materialFilter, setMaterialFilter] = useState<
    'ALL' | 'PVC' | 'PLASTIC_PART'
  >('ALL');
  const [driveFilter, setDriveFilter] = useState<'ALL' | DriveConfig>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [adjustTarget, setAdjustTarget] = useState<AdjustModalTarget | null>(
    null
  );
  const [adjustQty, setAdjustQty] = useState<number>(0);
  const [adjustReason, setAdjustReason] = useState<string>('');
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const adjustKeyRef = useRef<{ signature: string; key: string } | null>(null);

  useEffect(() => {
    setStageTab(initialStage);
  }, [initialStage]);

  useEffect(() => {
    if (!initialSearchSeed) return;
    setSearchQuery(initialSearchSeed.query);
    setMaterialFilter('ALL');
    setDriveFilter('ALL');
  }, [initialSearchSeed]);

  const s1Total = useMemo(
    () =>
      pvcStock.reduce((s, p) => s + getS1Qty(p), 0) +
      plasticPartsStock.reduce((s, pp) => s + getS1Qty(pp), 0),
    [pvcStock, plasticPartsStock]
  );

  const s2Total = useMemo(
    () =>
      pvcStock.reduce((s, p) => s + getS2Qty(p), 0) +
      plasticPartsStock.reduce((s, pp) => s + getS2Qty(pp), 0),
    [pvcStock, plasticPartsStock]
  );

  const s3Total = useMemo(
    () => products.reduce((s, p) => s + p.stockBalance, 0),
    [products]
  );

  const q = searchQuery.trim().toUpperCase();

  const filteredPvc = useMemo(
    () =>
      pvcStock.filter((item) => {
        if (driveFilter !== 'ALL' && item.driveConfig !== driveFilter) {
          return false;
        }
        if (!q) return true;
        return (
          item.reference.toUpperCase().includes(q) ||
          item.denomination.toUpperCase().includes(q) ||
          item.color.toUpperCase().includes(q)
        );
      }),
    [pvcStock, driveFilter, q]
  );

  const filteredPlasticParts = useMemo(
    () =>
      plasticPartsStock.filter((part) => {
        if (driveFilter !== 'ALL' && part.driveConfig !== driveFilter) {
          return false;
        }
        if (!q) return true;
        return (
          part.code.toUpperCase().includes(q) ||
          part.name.toUpperCase().includes(q) ||
          part.side.toUpperCase().includes(q)
        );
      }),
    [plasticPartsStock, driveFilter, q]
  );

  const filteredFinished = useMemo(
    () =>
      products.filter((prod) => {
        if (
          driveFilter !== 'ALL' &&
          !prod.denomination.toUpperCase().includes(driveFilter)
        ) {
          return false;
        }
        if (!q) return true;
        return (
          prod.reference.toUpperCase().includes(q) ||
          prod.denomination.toUpperCase().includes(q) ||
          prod.color.toUpperCase().includes(q)
        );
      }),
    [products, driveFilter, q]
  );

  const openAdjustModal = (target: AdjustModalTarget) => {
    setAdjustTarget(target);
    setAdjustQty(target.currentQuantity);
    setAdjustReason('');
    setAdjustError(null);
    adjustKeyRef.current = null;
  };

  const handleConfirmAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustTarget || !onSaveInventory) return;
    const cleanReason = adjustReason.trim();
    if (!cleanReason) {
      setAdjustError('Please enter a reason for this stock adjustment.');
      return;
    }
    if (adjustQty === adjustTarget.currentQuantity) {
      setAdjustError('Enter a different quantity to apply an adjustment.');
      return;
    }

    const submittedNewQuantity =
      adjustTarget.s2LineQuantity !== undefined
        ? adjustQty + adjustTarget.s2LineQuantity
        : adjustQty;

    const update: StockInventoryItemUpdate = {
      stockCategory: adjustTarget.stockCategory,
      ...(adjustTarget.stockCategory === 'PLASTIC_PART'
        ? { plasticPartId: adjustTarget.id }
        : { productId: adjustTarget.id }),
      reference: adjustTarget.referenceCode,
      newQuantity: submittedNewQuantity,
    };

    const signature = JSON.stringify({ update, cleanReason });
    const idempotencyKey =
      adjustKeyRef.current?.signature === signature
        ? adjustKeyRef.current.key
        : generateIdempotencyKey('inv');
    adjustKeyRef.current = { signature, key: idempotencyKey };

    setAdjustError(null);
    const outcome = await onSaveInventory([update], cleanReason, idempotencyKey);
    if (outcome.success) {
      adjustKeyRef.current = null;
      setAdjustTarget(null);
    } else if (outcome.error) {
      setAdjustError(outcome.error);
    }
  };

  const showPvc =
    (stageTab === 'S1' || stageTab === 'S2') &&
    (materialFilter === 'ALL' || materialFilter === 'PVC');
  const showPlastic =
    (stageTab === 'S1' || stageTab === 'S2') &&
    (materialFilter === 'ALL' || materialFilter === 'PLASTIC_PART');

  return (
    <div className="space-y-5">
      {/* Stage Switcher: S1 Warehouse | S2 Production Line | S3 Finished Goods */}
      <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            className="flex flex-wrap items-center gap-1.5 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl"
            role="tablist"
            aria-label="Stock stage"
          >
            {(
              [
                {
                  id: 'S1' as StockStageTab,
                  label: `S1 · Warehouse`,
                  count: `${s1Total.toLocaleString()} PCS`,
                },
                {
                  id: 'S2' as StockStageTab,
                  label: `S2 · Production Line`,
                  count: `${s2Total.toLocaleString()} PCS`,
                },
                {
                  id: 'S3' as StockStageTab,
                  label: `S3 · Finished Goods`,
                  count: `${s3Total.toLocaleString()} PCS`,
                },
              ] as const
            ).map((tab) => {
              const active = stageTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setStageTab(tab.id);
                    onStageChange?.(tab.id);
                  }}
                  className={`inline-flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-[#7F58AF] text-white'
                      : 'text-[#1E162B] hover:text-[#7F58AF]'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`font-mono tabular-nums text-[11px] ${
                      active ? 'text-[#FEB326]' : 'text-slate-500'
                    }`}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isManager && stageTab === 'S1' && onGoToReceive && (
              <button
                type="button"
                onClick={onGoToReceive}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-[#7F58AF] hover:bg-[#6B469B] rounded-xl transition-colors cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Receive to S1</span>
              </button>
            )}

            {isManager && stageTab === 'S3' && onSyncCatalogue && (
              <button
                type="button"
                onClick={onSyncCatalogue}
                disabled={isSyncingCatalogue}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1E162B] bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 rounded-xl transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 text-[#7F58AF] ${
                    isSyncingCatalogue ? 'animate-spin' : ''
                  }`}
                />
                <span>{isSyncingCatalogue ? 'Syncing...' : 'Sync Catalogue'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1E162B] bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 rounded-xl transition-colors cursor-pointer whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-[#7F58AF] ${
                  isLoading ? 'animate-spin' : ''
                }`}
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Stage Filters */}
        <div className="pt-3 border-t border-[#7F58AF]/15 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {stageTab !== 'S3' && (
              <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
                {(
                  [
                    { id: 'ALL', label: 'All Materials' },
                    { id: 'PVC', label: 'PVC (12)' },
                    { id: 'PLASTIC_PART', label: 'Plastic Parts (4)' },
                  ] as const
                ).map((mat) => (
                  <button
                    key={mat.id}
                    type="button"
                    onClick={() => setMaterialFilter(mat.id)}
                    className={`px-3 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                      materialFilter === mat.id
                        ? 'bg-[#1E162B] text-white'
                        : 'text-slate-600 hover:text-[#7F58AF]'
                    }`}
                  >
                    {mat.label}
                  </button>
                ))}
              </div>
            )}

            <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
              {(['ALL', 'LHD', 'RHD'] as const).map((drv) => (
                <button
                  key={drv}
                  type="button"
                  onClick={() => setDriveFilter(drv)}
                  className={`px-3 py-1 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    driveFilter === drv
                      ? 'bg-[#7F58AF] text-white'
                      : 'text-slate-600 hover:text-[#7F58AF]'
                  }`}
                >
                  {drv}
                </button>
              ))}
            </div>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search reference or name..."
              className="pl-8 pr-7 py-1.5 text-xs bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF] w-56"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-[#1E162B] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* S1 / S2 Material Tables */}
      {(stageTab === 'S1' || stageTab === 'S2') && (
        <div className="space-y-5">
          {showPvc && (
            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#1E162B]">
                  Raw PVC ({filteredPvc.length})
                </h2>
                <span className="text-xs text-slate-500 font-mono">
                  {stageTab === 'S1' ? 'S1 Warehouse' : 'S2 Production Line'}
                </span>
              </div>

              <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                      <th className="py-2.5 px-3.5">Reference</th>
                      <th className="py-2.5 px-3.5">Part &amp; Color</th>
                      <th className="py-2.5 px-3.5 text-right">
                        {stageTab === 'S1' ? 'S1 Warehouse' : 'S2 Line'}
                      </th>
                      <th className="py-2.5 px-3.5 text-right text-slate-500">
                        {stageTab === 'S1' ? 'On S2' : 'In S1'}
                      </th>
                      <th className="py-2.5 px-3.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                    {filteredPvc.map((pvc) => {
                      const s1 = getS1Qty(pvc);
                      const s2 = getS2Qty(pvc);
                      const primaryQty = stageTab === 'S1' ? s1 : s2;
                      const secondaryQty = stageTab === 'S1' ? s2 : s1;
                      return (
                        <tr key={pvc.id} className="hover:bg-[#FAF9F6]">
                          <td className="py-2.5 px-3.5 font-mono font-bold text-[#1E162B] whitespace-nowrap">
                            {pvc.reference}
                          </td>
                          <td className="py-2.5 px-3.5">
                            <span className="font-semibold text-[#1E162B]">
                              {pvc.denomination}
                            </span>
                            <span className="text-slate-500 ml-2">
                              · {pvc.color}
                            </span>
                          </td>
                          <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-extrabold text-[#1E162B] whitespace-nowrap">
                            {primaryQty} PCS
                          </td>
                          <td className="py-2.5 px-3.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                            {secondaryQty} PCS
                          </td>
                          <td className="py-2.5 px-3.5 text-right whitespace-nowrap space-x-2">
                            {s1 > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  onGoToTransfer({
                                    category: 'PVC',
                                    productId: pvc.id,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#7F58AF]/10 hover:bg-[#7F58AF] text-[#7F58AF] hover:text-white text-[11px] font-bold transition-colors cursor-pointer"
                              >
                                <span>Transfer S1 → S2</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            )}
                            {isManager && stageTab === 'S1' && onSaveInventory && (
                              <button
                                type="button"
                                onClick={() =>
                                  openAdjustModal({
                                    stockCategory: 'PVC',
                                    id: pvc.id,
                                    referenceCode: pvc.reference,
                                    name: `${pvc.denomination} · ${pvc.color}`,
                                    currentQuantity: s1,
                                    s2LineQuantity: s2,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FAF9F6] hover:bg-slate-200 border border-[#7F58AF]/25 text-[#1E162B] text-[11px] font-semibold cursor-pointer"
                              >
                                <SlidersHorizontal className="w-3 h-3" />
                                <span>Adjust</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {showPlastic && (
            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#1E162B] flex items-center gap-2">
                  <Package className="w-4 h-4 text-[#7F58AF]" />
                  <span>Plastic Parts ({filteredPlasticParts.length})</span>
                </h2>
                <span className="text-xs text-slate-500 font-mono">
                  {stageTab === 'S1' ? 'S1 Warehouse' : 'S2 Production Line'}
                </span>
              </div>

              <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                      <th className="py-2.5 px-3.5">Code</th>
                      <th className="py-2.5 px-3.5">Part</th>
                      <th className="py-2.5 px-3.5 text-right">
                        {stageTab === 'S1' ? 'S1 Warehouse' : 'S2 Line'}
                      </th>
                      <th className="py-2.5 px-3.5 text-right text-slate-500">
                        {stageTab === 'S1' ? 'On S2' : 'In S1'}
                      </th>
                      <th className="py-2.5 px-3.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                    {filteredPlasticParts.map((part) => {
                      const s1 = getS1Qty(part);
                      const s2 = getS2Qty(part);
                      const primaryQty = stageTab === 'S1' ? s1 : s2;
                      const secondaryQty = stageTab === 'S1' ? s2 : s1;
                      return (
                        <tr key={part.id} className="hover:bg-[#FAF9F6]">
                          <td className="py-2.5 px-3.5 font-mono font-bold text-[#1E162B] whitespace-nowrap">
                            {part.code}
                          </td>
                          <td className="py-2.5 px-3.5">
                            <span className="font-semibold text-[#1E162B]">
                              {part.name}
                            </span>
                            <span className="text-slate-500 font-mono ml-2">
                              · {part.driveConfig} · {part.side}
                            </span>
                          </td>
                          <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-extrabold text-[#1E162B] whitespace-nowrap">
                            {primaryQty} PCS
                          </td>
                          <td className="py-2.5 px-3.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                            {secondaryQty} PCS
                          </td>
                          <td className="py-2.5 px-3.5 text-right whitespace-nowrap space-x-2">
                            {s1 > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  onGoToTransfer({
                                    category: 'PLASTIC_PART',
                                    plasticPartId: part.id,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#7F58AF]/10 hover:bg-[#7F58AF] text-[#7F58AF] hover:text-white text-[11px] font-bold transition-colors cursor-pointer"
                              >
                                <span>Transfer S1 → S2</span>
                                <ArrowRight className="w-3 h-3" />
                              </button>
                            )}
                            {isManager && stageTab === 'S1' && onSaveInventory && (
                              <button
                                type="button"
                                onClick={() =>
                                  openAdjustModal({
                                    stockCategory: 'PLASTIC_PART',
                                    id: part.id,
                                    referenceCode: part.code,
                                    name: part.name,
                                    currentQuantity: s1,
                                    s2LineQuantity: s2,
                                  })
                                }
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FAF9F6] hover:bg-slate-200 border border-[#7F58AF]/25 text-[#1E162B] text-[11px] font-semibold cursor-pointer"
                              >
                                <SlidersHorizontal className="w-3 h-3" />
                                <span>Adjust</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* S3 Finished Goods Grid */}
      {stageTab === 'S3' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredFinished.map((product) => (
            <div
              key={product.id}
              className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex flex-col justify-between gap-3"
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-[#7F58AF] uppercase">
                    {product.color}
                  </span>
                  <span className="font-mono tabular-nums font-extrabold text-[#1E162B]">
                    {product.stockBalance} PCS
                  </span>
                </div>

                <div className="w-full rounded-xl bg-[#FAF9F6] p-2 flex items-center justify-center">
                  <img
                    src={product.imageUrl}
                    alt={`${product.reference} - ${product.denomination}`}
                    referrerPolicy="no-referrer"
                    className="w-full h-24 object-contain rounded-lg"
                  />
                </div>

                <div>
                  <p className="text-sm font-extrabold font-mono tabular-nums text-[#1E162B]">
                    {product.reference}
                  </p>
                  <p className="text-xs font-semibold text-slate-600">
                    {product.denomination}
                  </p>
                </div>
              </div>

              {isManager && onSaveInventory && (
                <div className="pt-2 border-t border-[#7F58AF]/15 flex items-center justify-between text-xs">
                  <span className="text-slate-500">S3 Finished</span>
                  <button
                    type="button"
                    onClick={() =>
                      openAdjustModal({
                        stockCategory: 'FINISHED_PRODUCT',
                        id: product.id,
                        referenceCode: product.reference,
                        name: `${product.denomination} · ${product.color}`,
                        currentQuantity: product.stockBalance,
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 text-[#1E162B] font-semibold cursor-pointer"
                  >
                    <SlidersHorizontal className="w-3 h-3 text-[#7F58AF]" />
                    <span>Adjust</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Manager Quick Stock Adjustment Modal */}
      {adjustTarget && (
        <div
          className="fixed inset-0 z-50 bg-[#1E162B]/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pomos-adjust-title"
        >
          <form
            onSubmit={handleConfirmAdjust}
            className="w-full max-w-md bg-white border-2 border-[#7F58AF] rounded-2xl p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#7F58AF]/15 pb-3">
              <div>
                <h3
                  id="pomos-adjust-title"
                  className="text-sm font-extrabold text-[#1E162B]"
                >
                  Adjust Stock · {adjustTarget.referenceCode}
                </h3>
                <p className="text-xs text-slate-600 mt-0.5">
                  {adjustTarget.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAdjustTarget(null)}
                className="p-1 text-slate-400 hover:text-[#1E162B] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-[#FAF9F6] border border-[#7F58AF]/20 space-y-1 text-xs font-mono tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-slate-600">
                  {adjustTarget.s2LineQuantity !== undefined
                    ? 'Current S1 Warehouse:'
                    : 'Current:'}{' '}
                  <strong>{adjustTarget.currentQuantity} PCS</strong>
                </span>
                <span
                  className={`font-bold ${
                    adjustQty - adjustTarget.currentQuantity > 0
                      ? 'text-emerald-700'
                      : adjustQty - adjustTarget.currentQuantity < 0
                      ? 'text-[#E84D8A]'
                      : 'text-slate-500'
                  }`}
                >
                  Change:{' '}
                  {adjustQty - adjustTarget.currentQuantity > 0
                    ? `+${adjustQty - adjustTarget.currentQuantity}`
                    : adjustQty - adjustTarget.currentQuantity}{' '}
                  PCS
                </span>
              </div>
              {adjustTarget.s2LineQuantity !== undefined && (
                <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1 border-t border-[#7F58AF]/10">
                  <span>
                    On S2 Line (unchanged):{' '}
                    <strong className="text-[#1E162B]">
                      {adjustTarget.s2LineQuantity} PCS
                    </strong>
                  </span>
                  <span>
                    Total (S1+S2):{' '}
                    <strong className="text-[#7F58AF]">
                      {adjustQty + adjustTarget.s2LineQuantity} PCS
                    </strong>
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isSavingInventory || adjustQty <= 0}
                onClick={() => setAdjustQty((prev) => Math.max(0, prev - 1))}
                className="p-3 rounded-xl bg-[#FAF9F6] hover:bg-[#E84D8A]/15 border border-[#7F58AF]/25 text-[#1E162B] cursor-pointer disabled:opacity-40"
              >
                <Minus className="w-4 h-4" />
              </button>
              <input
                type="number"
                min={0}
                max={1000000}
                value={adjustQty}
                onChange={(e) =>
                  setAdjustQty(
                    Math.max(0, parseInt(e.target.value || '0', 10) || 0)
                  )
                }
                disabled={isSavingInventory}
                className="w-full text-center py-2.5 px-3 text-xl font-extrabold font-mono tabular-nums text-[#1E162B] bg-[#FAF9F6] border-2 border-[#7F58AF]/35 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
              />
              <button
                type="button"
                disabled={isSavingInventory}
                onClick={() =>
                  setAdjustQty((prev) => Math.min(1000000, prev + 1))
                }
                className="p-3 rounded-xl bg-[#FAF9F6] hover:bg-[#64C5EB]/25 border border-[#7F58AF]/25 text-[#1E162B] cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="pomos-adjust-reason"
                className="text-xs font-bold text-[#1E162B] uppercase block"
              >
                Reason
              </label>
              <div className="flex flex-wrap gap-1.5">
                {ADJUST_REASON_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setAdjustReason(preset);
                      setAdjustError(null);
                    }}
                    className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg border cursor-pointer ${
                      adjustReason === preset
                        ? 'bg-[#7F58AF] text-white border-[#7F58AF]'
                        : 'bg-[#FAF9F6] text-slate-700 border-[#7F58AF]/20 hover:border-[#7F58AF]'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <input
                id="pomos-adjust-reason"
                type="text"
                maxLength={250}
                value={adjustReason}
                onChange={(e) => {
                  setAdjustReason(e.target.value);
                  setAdjustError(null);
                }}
                placeholder="Enter reason for audit log"
                className="w-full px-3 py-2 text-xs font-medium text-[#1E162B] bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
              />
            </div>

            {adjustError && (
              <p className="text-xs font-semibold text-[#E84D8A] bg-[#E84D8A]/10 border border-[#E84D8A]/30 rounded-xl px-3 py-2">
                {adjustError}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAdjustTarget(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-[#1E162B] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingInventory}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#7F58AF] hover:bg-[#6B469B] rounded-xl cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{isSavingInventory ? 'Saving...' : 'Save Adjustment'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

interface AllActivityHistoryViewProps {
  externalRefreshNonce?: number;
  initialFilterSeed?: {
    query?: string;
    action?: 'ALL' | StockTransactionType;
    seq: number;
  } | null;
}

function getPlainActionLabel(m: StockMovementHistoryRecord): string {
  if (
    m.movementType === 'PVC_RECEIPT' ||
    m.movementType === 'PLASTIC_PART_RECEIPT' ||
    m.transactionType === 'RECEIPT'
  ) {
    return 'Received to S1';
  }
  if (
    m.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ||
    m.transactionType === 'TRANSFER'
  ) {
    return 'Transferred S1 → S2';
  }
  if (
    m.movementType === 'PRODUCTION_IN' ||
    m.movementType === 'FINISHED_PRODUCT_CREATION' ||
    m.movementType === 'PVC_CONSUMPTION' ||
    m.movementType === 'PLASTIC_PART_CONSUMPTION' ||
    m.transactionType === 'PRODUCTION'
  ) {
    return 'Produced S2 → S3';
  }
  return 'Stock Adjustment';
}

function getStageLabel(m: StockMovementHistoryRecord): string {
  if (
    m.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ||
    m.transactionType === 'TRANSFER'
  ) {
    return 'S1 → S2';
  }
  if (m.stockLocation === 'WAREHOUSE') return 'S1 Warehouse';
  if (m.stockLocation === 'PRODUCTION_LINE') return 'S2 Line';
  if (m.stockLocation === 'FINISHED_GOODS' || m.stockCategory === 'FINISHED_PRODUCT') {
    return 'S3 Finished';
  }
  return '—';
}

function formatHistoryDate(rawIso: string): string {
  const dt = new Date(rawIso);
  if (Number.isNaN(dt.getTime())) return rawIso;
  return dt.toISOString().replace('T', ' ').slice(0, 16);
}

export const AllActivityHistoryView: React.FC<AllActivityHistoryViewProps> = ({
  externalRefreshNonce = 0,
  initialFilterSeed = null,
}) => {
  const { getToken } = useAuth();
  const [movements, setMovements] = useState<StockMovementHistoryRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [categoryFilter, setCategoryFilter] = useState<'ALL' | StockCategory>(
    'ALL'
  );
  const [actionFilter, setActionFilter] = useState<
    'ALL' | StockTransactionType
  >('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const requestSeqRef = useRef<number>(0);

  useEffect(() => {
    if (!initialFilterSeed) return;
    setCategoryFilter('ALL');
    setActionFilter(initialFilterSeed.action ?? 'ALL');
    setSearchQuery(initialFilterSeed.query ?? '');
  }, [initialFilterSeed]);

  const loadHistory = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const token = await getToken();
      const filters: StockMovementHistoryFilter = { limit: 500 };
      if (categoryFilter !== 'ALL') {
        filters.stockCategory = categoryFilter;
      }
      if (actionFilter !== 'ALL') {
        filters.transactionType = actionFilter;
      }
      const data = await fetchStockMovementHistory(filters, token);
      if (seq !== requestSeqRef.current) return;
      setMovements(data);
    } catch (err: any) {
      if (seq !== requestSeqRef.current) return;
      setErrorMessage(err?.message || 'Unable to load factory activity log.');
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [getToken, categoryFilter, actionFilter]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory, externalRefreshNonce]);

  const filteredMovements = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    if (!q) return movements;
    return movements.filter((m) =>
      [
        m.referenceCode,
        m.referenceName,
        m.color,
        m.serialNumber,
        m.supplier,
        m.notes,
        m.reason,
        m.createdBy,
        getPlainActionLabel(m),
      ].some((v) => v && v.toUpperCase().includes(q))
    );
  }, [movements, searchQuery]);

  const hasFilters =
    categoryFilter !== 'ALL' ||
    actionFilter !== 'ALL' ||
    searchQuery.trim() !== '';

  return (
    <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
            {(
              [
                { id: 'ALL', label: 'All Actions' },
                { id: 'RECEIPT', label: 'Received (S1)' },
                { id: 'TRANSFER', label: 'Transfer (S1 → S2)' },
                { id: 'PRODUCTION', label: 'Produced (S2 → S3)' },
                { id: 'ADJUSTMENT', label: 'Adjustments' },
              ] as const
            ).map((act) => (
              <button
                key={act.id}
                type="button"
                onClick={() => setActionFilter(act.id)}
                className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  actionFilter === act.id
                    ? 'bg-[#7F58AF] text-white'
                    : 'text-slate-600 hover:text-[#7F58AF]'
                }`}
              >
                {act.label}
              </button>
            ))}
          </div>

          <select
            value={categoryFilter}
            onChange={(e) =>
              setCategoryFilter(e.target.value as 'ALL' | StockCategory)
            }
            aria-label="Filter by stock type"
            className="px-3 py-2 text-xs font-semibold bg-[#FAF9F6] text-[#1E162B] border border-[#7F58AF]/25 rounded-xl focus:outline-none focus:border-[#7F58AF] cursor-pointer"
          >
            <option value="ALL">All Types</option>
            <option value="PVC">Raw PVC</option>
            <option value="PLASTIC_PART">Plastic Parts</option>
            <option value="FINISHED_PRODUCT">Finished Goods</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search reference, serial, user..."
              className="pl-8 pr-7 py-1.5 text-xs bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF] w-56"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-[#1E162B] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setCategoryFilter('ALL');
                setActionFilter('ALL');
                setSearchQuery('');
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-[#7F58AF] bg-[#FAF9F6] border border-[#7F58AF]/25 rounded-xl cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          )}

          <button
            type="button"
            onClick={loadHistory}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#1E162B] bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 rounded-xl cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 text-[#7F58AF] ${
                isLoading ? 'animate-spin' : ''
              }`}
            />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-[#E84D8A]/10 border border-[#E84D8A]/40 flex items-center justify-between gap-3 text-xs text-[#1E162B]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-[#E84D8A]" />
            <span className="font-semibold">{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={loadHistory}
            className="px-3 py-1 rounded-lg bg-[#E84D8A] text-white font-bold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {isLoading && movements.length === 0 ? (
        <p className="py-10 text-center text-xs text-slate-500">
          Loading S1–S3 history...
        </p>
      ) : filteredMovements.length === 0 ? (
        <p className="py-10 text-center text-xs text-slate-500">
          No activity matches the active filter.
        </p>
      ) : (
        <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                <th className="py-2.5 px-3.5">Date</th>
                <th className="py-2.5 px-3.5">Action</th>
                <th className="py-2.5 px-3.5">Stage</th>
                <th className="py-2.5 px-3.5">Item</th>
                <th className="py-2.5 px-3.5 text-right">Qty</th>
                <th className="py-2.5 px-3.5">Details</th>
                <th className="py-2.5 px-3.5">By</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
              {filteredMovements.map((entry) => {
                const actionLabel = getPlainActionLabel(entry);
                const stageLabel = getStageLabel(entry);
                const isTransfer =
                  entry.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ||
                  entry.transactionType === 'TRANSFER';
                const qtyText = isTransfer
                  ? `${entry.quantity} PCS`
                  : entry.quantity > 0
                  ? `+${entry.quantity} PCS`
                  : `${entry.quantity} PCS`;
                const details = [
                  entry.serialNumber ? `SN ${entry.serialNumber}` : null,
                  entry.supplier ? `Supplier: ${entry.supplier}` : null,
                  entry.reason || entry.notes || null,
                ]
                  .filter(Boolean)
                  .join(' · ');

                return (
                  <tr key={entry.id} className="hover:bg-[#FAF9F6]">
                    <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {formatHistoryDate(entry.createdAt)}
                    </td>
                    <td className="py-2.5 px-3.5 font-semibold text-[#1E162B] whitespace-nowrap">
                      {actionLabel}
                    </td>
                    <td className="py-2.5 px-3.5 font-mono text-slate-600 whitespace-nowrap">
                      {stageLabel}
                    </td>
                    <td className="py-2.5 px-3.5">
                      <span className="font-mono font-bold text-[#1E162B]">
                        {entry.referenceCode}
                      </span>
                      <span className="text-slate-500 ml-2">
                        {entry.referenceName}
                      </span>
                    </td>
                    <td
                      className={`py-2.5 px-3.5 text-right font-mono tabular-nums font-bold whitespace-nowrap ${
                        isTransfer
                          ? 'text-[#7F58AF]'
                          : entry.quantity > 0
                          ? 'text-emerald-700'
                          : 'text-[#E84D8A]'
                      }`}
                    >
                      {qtyText}
                    </td>
                    <td className="py-2.5 px-3.5 text-slate-600 max-w-[260px] truncate">
                      {details || '—'}
                    </td>
                    <td className="py-2.5 px-3.5 font-mono text-slate-600 whitespace-nowrap">
                      {entry.createdBy || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
