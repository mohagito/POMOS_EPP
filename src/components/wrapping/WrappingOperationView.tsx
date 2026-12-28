import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Minus,
  Package,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  DriveConfig,
  IncomingMaterialCategory,
  MaterialTransferRecord,
  PlasticPartWithStock,
  PvcProductWithStock,
} from '../../types/index.ts';
import {
  executeMaterialTransfer,
  generateIdempotencyKey,
} from '../../services/stockService.ts';
import { notifyQrError, notifyToastSuccess } from '../../lib/swal.ts';

export interface TransferSelectionSeed {
  category: IncomingMaterialCategory;
  productId?: number | null;
  plasticPartId?: number | null;
  seq: number;
}

interface WrappingOperationViewProps {
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  transfers: MaterialTransferRecord[];
  isLoadingStock: boolean;
  isLoadingTransfers: boolean;
  initialSelection?: TransferSelectionSeed | null;
  onRefreshAll: () => Promise<void>;
  onTransferCompleted: (
    transfer: MaterialTransferRecord
  ) => Promise<void> | void;
}

const COLOR_ORDER = ['COSMIC BLUE', 'MISTRAL', 'TITAN BLACK'];

function sortPvcByColor(items: PvcProductWithStock[]): PvcProductWithStock[] {
  return [...items].sort((a, b) => {
    const idxA = COLOR_ORDER.indexOf(a.color.toUpperCase());
    const idxB = COLOR_ORDER.indexOf(b.color.toUpperCase());
    const orderA = idxA === -1 ? 99 : idxA;
    const orderB = idxB === -1 ? 99 : idxB;
    if (orderA !== orderB) return orderA - orderB;
    return a.id - b.id;
  });
}

function getS1Qty(item: {
  warehouseStockBalance?: number;
  stockBalance: number;
}): number {
  return item.warehouseStockBalance ?? item.stockBalance;
}

function getS2Qty(item: { productionLineStockBalance?: number }): number {
  return item.productionLineStockBalance ?? 0;
}

function formatUtcDateTime(rawIso: string): string {
  const dt = new Date(rawIso);
  if (Number.isNaN(dt.getTime())) return rawIso;
  return dt.toISOString().replace('T', ' ').slice(0, 16);
}

export const WrappingOperationView: React.FC<WrappingOperationViewProps> = ({
  pvcStock,
  plasticPartsStock,
  transfers,
  isLoadingStock,
  isLoadingTransfers,
  initialSelection,
  onRefreshAll,
  onTransferCompleted,
}) => {
  const { getToken } = useAuth();

  const [materialCategory, setMaterialCategory] =
    useState<IncomingMaterialCategory>(() => initialSelection?.category ?? 'PVC');
  const [pvcDriveFilter, setPvcDriveFilter] = useState<'ALL' | DriveConfig>('ALL');
  const [selectedPvcId, setSelectedPvcId] = useState<number | null>(() =>
    initialSelection?.category === 'PVC' && initialSelection.productId
      ? initialSelection.productId
      : null
  );
  const [selectedPlasticPartId, setSelectedPlasticPartId] = useState<
    number | null
  >(() =>
    initialSelection?.category === 'PLASTIC_PART' &&
    initialSelection.plasticPartId
      ? initialSelection.plasticPartId
      : null
  );

  const [quantityInput, setQuantityInput] = useState<string>('1');
  const [notes, setNotes] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [lastTransfer, setLastTransfer] =
    useState<MaterialTransferRecord | null>(null);

  const [historySearch, setHistorySearch] = useState<string>('');

  const isSubmittingRef = useRef<boolean>(false);
  const pendingOperationRef = useRef<{
    signature: string;
    key: string;
  } | null>(null);

  useEffect(() => {
    if (!initialSelection) return;
    setMaterialCategory(initialSelection.category);
    setPvcDriveFilter('ALL');
    if (initialSelection.category === 'PVC' && initialSelection.productId) {
      setSelectedPvcId(initialSelection.productId);
    } else if (
      initialSelection.category === 'PLASTIC_PART' &&
      initialSelection.plasticPartId
    ) {
      setSelectedPlasticPartId(initialSelection.plasticPartId);
    }
    setSubmitError(null);
  }, [initialSelection]);

  const sortedPvcList = useMemo(() => {
    const filtered =
      pvcDriveFilter === 'ALL'
        ? pvcStock
        : pvcStock.filter((item) => item.driveConfig === pvcDriveFilter);
    return sortPvcByColor(filtered);
  }, [pvcStock, pvcDriveFilter]);

  useEffect(() => {
    if (sortedPvcList.length === 0) return;
    if (!sortedPvcList.some((p) => p.id === selectedPvcId)) {
      const seededPvcId =
        initialSelection?.category === 'PVC' ? initialSelection.productId : null;
      if (seededPvcId && sortedPvcList.some((p) => p.id === seededPvcId)) {
        setSelectedPvcId(seededPvcId);
      } else {
        setSelectedPvcId(sortedPvcList[0].id);
      }
    }
  }, [sortedPvcList, selectedPvcId, initialSelection]);

  useEffect(() => {
    if (plasticPartsStock.length === 0) return;
    if (!plasticPartsStock.some((pp) => pp.id === selectedPlasticPartId)) {
      const seededPlasticId =
        initialSelection?.category === 'PLASTIC_PART'
          ? initialSelection.plasticPartId
          : null;
      if (
        seededPlasticId &&
        plasticPartsStock.some((pp) => pp.id === seededPlasticId)
      ) {
        setSelectedPlasticPartId(seededPlasticId);
      } else {
        setSelectedPlasticPartId(plasticPartsStock[0].id);
      }
    }
  }, [plasticPartsStock, selectedPlasticPartId, initialSelection]);

  const selectedPvc = useMemo(
    () => pvcStock.find((p) => p.id === selectedPvcId) ?? null,
    [pvcStock, selectedPvcId]
  );

  const selectedPlasticPart = useMemo(
    () =>
      plasticPartsStock.find((pp) => pp.id === selectedPlasticPartId) ?? null,
    [plasticPartsStock, selectedPlasticPartId]
  );

  const activeTarget =
    materialCategory === 'PVC' ? selectedPvc : selectedPlasticPart;

  const s1Balance = activeTarget ? getS1Qty(activeTarget) : 0;
  const s2Balance = activeTarget ? getS2Qty(activeTarget) : 0;

  const parsedQuantity = useMemo(() => {
    const trimmed = quantityInput.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    return Number(trimmed);
  }, [quantityInput]);

  const validationError = useMemo(() => {
    if (!activeTarget) {
      return materialCategory === 'PVC'
        ? 'Select a PVC reference.'
        : 'Select a Plastic Part.';
    }
    if (
      !Number.isInteger(parsedQuantity) ||
      parsedQuantity < 1 ||
      parsedQuantity > 1_000_000
    ) {
      return 'Enter a whole quantity of at least 1 PCS.';
    }
    if (s1Balance <= 0) {
      return 'No stock available in S1 Warehouse for this item.';
    }
    if (parsedQuantity > s1Balance) {
      return `Only ${s1Balance} PCS available in S1 Warehouse.`;
    }
    return null;
  }, [activeTarget, materialCategory, parsedQuantity, s1Balance]);

  const canSubmit = !isSubmitting && validationError === null;

  const filteredTransfers = useMemo(() => {
    const q = historySearch.trim().toUpperCase();
    if (!q) return transfers.slice(0, 40);
    return transfers
      .filter(
        (t) =>
          t.referenceCode.toUpperCase().includes(q) ||
          t.referenceName.toUpperCase().includes(q) ||
          t.createdBy.toUpperCase().includes(q) ||
          (t.notes && t.notes.toUpperCase().includes(q))
      )
      .slice(0, 40);
  }, [transfers, historySearch]);

  const handleStepQuantity = (delta: number) => {
    const base =
      Number.isInteger(parsedQuantity) && parsedQuantity > 0
        ? parsedQuantity
        : 1;
    const upperBound = s1Balance > 0 ? s1Balance : 1_000_000;
    const next = Math.min(upperBound, Math.max(1, base + delta));
    setQuantityInput(String(next));
    setSubmitError(null);
  };

  const resolveOperationKey = (signaturePayload: unknown): string => {
    const signature = JSON.stringify(signaturePayload);
    if (
      pendingOperationRef.current &&
      pendingOperationRef.current.signature === signature
    ) {
      return pendingOperationRef.current.key;
    }
    const newKey = generateIdempotencyKey('trf');
    pendingOperationRef.current = { signature, key: newKey };
    return newKey;
  };

  const handleSubmitTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current || validationError !== null) return;

    const cleanNotes = notes.trim() ? notes.trim() : null;
    const targetProductId =
      materialCategory === 'PVC' ? selectedPvc?.id ?? null : null;
    const targetPlasticPartId =
      materialCategory === 'PLASTIC_PART'
        ? selectedPlasticPart?.id ?? null
        : null;
    const targetReference =
      materialCategory === 'PVC'
        ? selectedPvc?.reference ?? null
        : selectedPlasticPart?.code ?? null;

    if (
      (materialCategory === 'PVC' && !targetProductId) ||
      (materialCategory === 'PLASTIC_PART' && !targetPlasticPartId)
    ) {
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);

    const idempotencyKey = resolveOperationKey({
      materialCategory,
      productId: targetProductId,
      plasticPartId: targetPlasticPartId,
      quantity: parsedQuantity,
      notes: cleanNotes,
    });

    try {
      const token = await getToken();
      const response = await executeMaterialTransfer(
        {
          materialCategory,
          productId: targetProductId,
          plasticPartId: targetPlasticPartId,
          reference: targetReference,
          quantity: parsedQuantity,
          notes: cleanNotes,
          idempotencyKey,
        },
        token
      );

      if (!response || response.success !== true || !response.transfer) {
        setSubmitError(
          'Transfer was not confirmed. Please try again.'
        );
        return;
      }

      pendingOperationRef.current = null;
      setLastTransfer(response.transfer);
      setQuantityInput('1');
      setNotes('');

      notifyToastSuccess(
        `Transferred ${response.transfer.quantity} PCS · ${response.transfer.referenceCode}`,
        `S1: ${response.transfer.updatedWarehouseBalance} PCS → S2 Line: ${response.transfer.updatedProductionLineBalance} PCS`
      );

      await onTransferCompleted(response.transfer);
    } catch (err: any) {
      const msg = err?.message || 'Unable to complete transfer.';
      setSubmitError(msg);
      notifyQrError('Transfer Failed', msg);

      if (err?.code === 'INSUFFICIENT_WAREHOUSE_STOCK') {
        void onRefreshAll().catch(() => {});
      }
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const isRefreshingAny = isLoadingStock || isLoadingTransfers;

  return (
    <div className="space-y-5">
      {/* Clean Material Type Bar */}
      <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl"
            role="tablist"
            aria-label="Material type"
          >
            {(
              [
                { id: 'PVC' as IncomingMaterialCategory, label: `PVC (${pvcStock.length})` },
                {
                  id: 'PLASTIC_PART' as IncomingMaterialCategory,
                  label: `Plastic Parts (${plasticPartsStock.length})`,
                },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={materialCategory === cat.id}
                disabled={isSubmitting}
                onClick={() => {
                  setMaterialCategory(cat.id);
                  setSubmitError(null);
                }}
                className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  materialCategory === cat.id
                    ? 'bg-[#7F58AF] text-white'
                    : 'text-slate-600 hover:text-[#7F58AF]'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>

          {materialCategory === 'PVC' && (
            <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
              {(['ALL', 'LHD', 'RHD'] as const).map((drv) => (
                <button
                  key={drv}
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setPvcDriveFilter(drv)}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    pvcDriveFilter === drv
                      ? 'bg-[#1E162B] text-white'
                      : 'text-slate-600 hover:text-[#7F58AF]'
                  }`}
                >
                  {drv}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => void onRefreshAll()}
          disabled={isRefreshingAny || isSubmitting}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[#1E162B] bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 rounded-xl transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 text-[#7F58AF] ${isRefreshingAny ? 'animate-spin' : ''}`}
          />
          <span>Refresh</span>
        </button>
      </div>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* Left: Material Reference Selector */}
        <div className="xl:col-span-7 bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-4">
          <h2 className="text-sm font-bold text-[#1E162B]">
            1. Select Material
          </h2>

          {materialCategory === 'PVC' ? (
            sortedPvcList.length === 0 ? (
              <div className="py-10 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
                {isLoadingStock ? 'Loading PVC stock...' : 'No PVC references found.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {sortedPvcList.map((pvc) => {
                  const isSelected = pvc.id === selectedPvcId;
                  const whQty = getS1Qty(pvc);
                  const lnQty = getS2Qty(pvc);
                  return (
                    <button
                      key={pvc.id}
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => {
                        setSelectedPvcId(pvc.id);
                        setSubmitError(null);
                      }}
                      className={`text-left bg-white rounded-2xl p-3 border-2 transition-colors cursor-pointer flex flex-col justify-between gap-2.5 ${
                        isSelected
                          ? 'border-[#7F58AF] bg-[#7F58AF]/[0.03]'
                          : 'border-[#7F58AF]/20 hover:border-[#7F58AF]'
                      } disabled:opacity-60`}
                    >
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-bold text-[#7F58AF] uppercase truncate">
                            {pvc.color}
                          </span>
                          <span className="font-mono text-slate-500 shrink-0">
                            {pvc.driveConfig} · {pvc.side === 'DRIVER' ? 'DRV' : 'PSG'}
                          </span>
                        </div>

                        <div className="w-full h-16 rounded-xl bg-[#FAF9F6] p-1.5 flex items-center justify-center">
                          <img
                            src={pvc.imageUrl}
                            alt={pvc.reference}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-contain rounded-lg"
                          />
                        </div>

                        <p className="text-xs font-extrabold font-mono tabular-nums text-[#1E162B] truncate">
                          {pvc.reference}
                        </p>
                      </div>

                      <div className="pt-2 border-t border-[#7F58AF]/15 flex items-center justify-between text-[11px] font-mono tabular-nums">
                        <span className={whQty > 0 ? 'font-bold text-[#1E162B]' : 'text-slate-400'}>
                          S1: {whQty}
                        </span>
                        <span className={lnQty > 0 ? 'font-bold text-[#7F58AF]' : 'text-slate-400'}>
                          S2: {lnQty}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )
          ) : plasticPartsStock.length === 0 ? (
            <div className="py-10 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
              {isLoadingStock
                ? 'Loading Plastic Parts...'
                : 'No Plastic Parts found.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              {plasticPartsStock.map((part) => {
                const isSelected = part.id === selectedPlasticPartId;
                const whQty = getS1Qty(part);
                const lnQty = getS2Qty(part);
                return (
                  <button
                    key={part.id}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => {
                      setSelectedPlasticPartId(part.id);
                      setSubmitError(null);
                    }}
                    className={`text-left bg-white rounded-2xl p-4 border-2 transition-colors cursor-pointer flex flex-col justify-between gap-3 ${
                      isSelected
                        ? 'border-[#7F58AF] bg-[#7F58AF]/[0.03]'
                        : 'border-[#7F58AF]/20 hover:border-[#7F58AF]'
                    } disabled:opacity-60`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Package className="w-5 h-5 text-[#7F58AF]" />
                      <span className="text-[11px] font-mono font-bold text-slate-500">
                        {part.driveConfig} · {part.side}
                      </span>
                    </div>

                    <div className="space-y-0.5">
                      <p className="text-sm font-extrabold font-mono tabular-nums text-[#1E162B]">
                        {part.code}
                      </p>
                      <p className="text-xs font-semibold text-slate-600">
                        {part.name}
                      </p>
                    </div>

                    <div className="pt-2 border-t border-[#7F58AF]/15 flex items-center justify-between text-xs font-mono tabular-nums">
                      <span className={whQty > 0 ? 'font-bold text-[#1E162B]' : 'text-slate-400'}>
                        S1 Warehouse: {whQty} PCS
                      </span>
                      <span className={lnQty > 0 ? 'font-bold text-[#7F58AF]' : 'text-slate-400'}>
                        S2 Line: {lnQty} PCS
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Transfer S1 -> S2 Form */}
        <div className="xl:col-span-5 xl:sticky xl:top-4">
          <form
            onSubmit={handleSubmitTransfer}
            className="bg-white border-2 border-[#7F58AF] rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-[#7F58AF]/15 pb-3">
              <h2 className="text-sm font-bold text-[#1E162B]">
                2. Transfer S1 → S2
              </h2>
              <span className="text-xs font-semibold text-[#7F58AF]">
                {materialCategory === 'PVC' ? 'PVC' : 'Plastic Part'}
              </span>
            </div>

            {activeTarget ? (
              <>
                <div className="p-3.5 rounded-xl bg-[#FAF9F6] border border-[#7F58AF]/20 flex items-center gap-3.5">
                  {materialCategory === 'PVC' && selectedPvc ? (
                    <>
                      <div className="w-16 h-12 bg-white rounded-lg p-1 flex items-center justify-center shrink-0">
                        <img
                          src={selectedPvc.imageUrl}
                          alt={selectedPvc.reference}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-contain"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-base font-extrabold font-mono tabular-nums text-[#1E162B]">
                          {selectedPvc.reference}
                        </p>
                        <p className="text-xs font-semibold text-slate-600 truncate">
                          {selectedPvc.denomination} · {selectedPvc.color}
                        </p>
                      </div>
                    </>
                  ) : selectedPlasticPart ? (
                    <>
                      <Package className="w-6 h-6 text-[#7F58AF] shrink-0" />
                      <div className="min-w-0 flex-1">
                        <p className="text-base font-extrabold font-mono tabular-nums text-[#1E162B]">
                          {selectedPlasticPart.code}
                        </p>
                        <p className="text-xs font-semibold text-slate-600 truncate">
                          {selectedPlasticPart.name}
                        </p>
                      </div>
                    </>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 gap-3 font-mono tabular-nums">
                  <div
                    className={`p-3 rounded-xl border ${
                      s1Balance > 0
                        ? 'bg-[#FAF9F6] border-[#64C5EB]/50'
                        : 'bg-[#E84D8A]/10 border-[#E84D8A]/40'
                    }`}
                  >
                    <span className="text-[11px] font-sans font-semibold text-slate-500 block">
                      S1 · Warehouse
                    </span>
                    <span className="text-xl font-extrabold text-[#1E162B]">
                      {s1Balance} PCS
                    </span>
                  </div>

                  <div className="p-3 rounded-xl border bg-[#FAF9F6] border-[#7F58AF]/25">
                    <span className="text-[11px] font-sans font-semibold text-slate-500 block">
                      S2 · Production Line
                    </span>
                    <span className="text-xl font-extrabold text-[#7F58AF]">
                      {s2Balance} PCS
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="pomos-transfer-quantity"
                      className="text-xs font-bold text-[#1E162B] uppercase"
                    >
                      Quantity (PCS)
                    </label>
                    {s1Balance > 0 && (
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => {
                          setQuantityInput(String(s1Balance));
                          setSubmitError(null);
                        }}
                        className="text-xs font-mono font-bold text-[#7F58AF] hover:underline cursor-pointer"
                      >
                        Use Max ({s1Balance})
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isSubmitting || parsedQuantity <= 1}
                      onClick={() => handleStepQuantity(-1)}
                      aria-label="Decrease quantity by 1"
                      className="p-3 rounded-xl bg-[#FAF9F6] hover:bg-[#E84D8A]/15 border border-[#7F58AF]/25 text-[#1E162B] cursor-pointer disabled:opacity-40"
                    >
                      <Minus className="w-4 h-4" />
                    </button>

                    <input
                      id="pomos-transfer-quantity"
                      type="number"
                      min={1}
                      max={1000000}
                      step={1}
                      disabled={isSubmitting}
                      value={quantityInput}
                      onChange={(e) => {
                        setQuantityInput(e.target.value);
                        setSubmitError(null);
                      }}
                      className="w-full text-center py-2.5 px-3 text-xl font-extrabold font-mono tabular-nums text-[#1E162B] bg-[#FAF9F6] border-2 border-[#7F58AF]/35 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                    />

                    <button
                      type="button"
                      disabled={
                        isSubmitting ||
                        (s1Balance > 0 && parsedQuantity >= s1Balance)
                      }
                      onClick={() => handleStepQuantity(1)}
                      aria-label="Increase quantity by 1"
                      className="p-3 rounded-xl bg-[#FAF9F6] hover:bg-[#64C5EB]/25 border border-[#7F58AF]/25 text-[#1E162B] cursor-pointer disabled:opacity-40"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="pomos-transfer-notes"
                    className="text-xs font-bold text-[#1E162B] uppercase block mb-1"
                  >
                    Note (Optional)
                  </label>
                  <input
                    id="pomos-transfer-notes"
                    type="text"
                    maxLength={200}
                    disabled={isSubmitting}
                    value={notes}
                    onChange={(e) => {
                      setNotes(e.target.value);
                      setSubmitError(null);
                    }}
                    placeholder="Shift or pallet note"
                    className="w-full px-3 py-2 text-xs font-medium text-[#1E162B] bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                  />
                </div>

                {validationError && (
                  <p className="text-xs font-semibold text-[#E84D8A] bg-[#E84D8A]/10 border border-[#E84D8A]/30 rounded-xl px-3 py-2">
                    {validationError}
                  </p>
                )}

                {submitError && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-[#E84D8A]/10 border border-[#E84D8A]/40 flex items-start justify-between gap-2 text-xs text-[#1E162B]"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-[#E84D8A] shrink-0 mt-0.5" />
                      <p className="font-semibold">{submitError}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSubmitError(null)}
                      className="text-[#E84D8A] font-bold hover:underline cursor-pointer shrink-0"
                    >
                      Dismiss
                    </button>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={!canSubmit}
                  className={`w-full py-3.5 px-5 rounded-xl font-extrabold text-sm tracking-wider uppercase flex items-center justify-center gap-2 transition-colors whitespace-nowrap ${
                    canSubmit
                      ? 'bg-[#7F58AF] hover:bg-[#6B469B] text-white cursor-pointer'
                      : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                  }`}
                >
                  <span>
                    {isSubmitting
                      ? 'TRANSFERRING...'
                      : Number.isInteger(parsedQuantity) && parsedQuantity > 0
                      ? `TRANSFER TO S2 (${parsedQuantity} PCS)`
                      : 'TRANSFER TO S2'}
                  </span>
                  <ArrowRight className="w-4 h-4 text-[#FEB326]" />
                </button>
              </>
            ) : (
              <div className="py-10 text-center text-xs font-semibold text-slate-500">
                Select a material on the left to transfer from S1 to S2.
              </div>
            )}

            {lastTransfer && (
              <div
                role="status"
                className="p-3 rounded-xl bg-[#64C5EB]/15 border border-[#64C5EB]/50 space-y-1 text-xs text-[#1E162B]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-[#7F58AF]" />
                    <span>
                      Moved {lastTransfer.quantity} PCS ({lastTransfer.referenceCode})
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastTransfer(null)}
                    className="text-[#7F58AF] font-bold hover:underline cursor-pointer"
                  >
                    Hide
                  </button>
                </div>
                <p className="font-mono text-[11px] text-slate-700">
                  S1 Warehouse: <strong>{lastTransfer.updatedWarehouseBalance} PCS</strong> · S2 Line:{' '}
                  <strong>{lastTransfer.updatedProductionLineBalance} PCS</strong>
                </p>
              </div>
            )}
          </form>
        </div>
      </div>

      {/* Recent Transfers List */}
      <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-bold text-[#1E162B]">
            Recent Transfers (S1 → S2)
          </h2>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={historySearch}
              onChange={(e) => setHistorySearch(e.target.value)}
              placeholder="Search reference or user..."
              className="pl-8 pr-7 py-1.5 text-xs bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF] w-56"
            />
            {historySearch && (
              <button
                type="button"
                onClick={() => setHistorySearch('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-[#1E162B] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {isLoadingTransfers && transfers.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">
            Loading recent transfers...
          </p>
        ) : filteredTransfers.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">
            No transfers recorded yet.
          </p>
        ) : (
          <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                  <th className="py-2.5 px-3.5">Date</th>
                  <th className="py-2.5 px-3.5">Item</th>
                  <th className="py-2.5 px-3.5 text-right">Quantity</th>
                  <th className="py-2.5 px-3.5">Note</th>
                  <th className="py-2.5 px-3.5">By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                {filteredTransfers.map((trf) => (
                  <tr key={trf.id} className="hover:bg-[#FAF9F6]">
                    <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {formatUtcDateTime(trf.createdAt)}
                    </td>
                    <td className="py-2.5 px-3.5">
                      <span className="font-mono font-bold text-[#1E162B]">
                        {trf.referenceCode}
                      </span>
                      <span className="text-slate-500 ml-2">
                        {trf.materialCategory === 'PVC' ? 'PVC' : 'Plastic Part'} · {trf.referenceName}
                      </span>
                    </td>
                    <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-bold text-[#7F58AF] whitespace-nowrap">
                      {trf.quantity} PCS
                    </td>
                    <td className="py-2.5 px-3.5 text-slate-600 max-w-[200px] truncate">
                      {trf.notes || '—'}
                    </td>
                    <td className="py-2.5 px-3.5 font-mono text-slate-600 whitespace-nowrap">
                      {trf.createdBy}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
