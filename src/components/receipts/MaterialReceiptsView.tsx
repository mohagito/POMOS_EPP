import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CheckSquare,
  Layers,
  Minus,
  Package,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Square,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.tsx';
import {
  BatchReceiptLineItemInput,
  DriveConfig,
  IncomingMaterialBatchRecord,
  IncomingMaterialCategory,
  MaterialReceiptRecord,
  PlasticPartWithStock,
  PvcProductWithStock,
} from '../../types/index.ts';
import {
  createMaterialReceipt,
  createMaterialReceiptBatch,
  generateIdempotencyKey,
} from '../../services/stockService.ts';
import {
  confirmIncomingQrOverflowPrint,
  notifyQrError,
  notifyToastSuccess,
} from '../../lib/swal.ts';
import {
  calculatePackageCountPreview,
  INCOMING_MAX_LABELS_PER_A4_PAGE,
} from '../../lib/incomingQrHelpers.ts';

interface MaterialReceiptsViewProps {
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  receipts: MaterialReceiptRecord[];
  isLoadingStock: boolean;
  isLoadingReceipts: boolean;
  onRefreshAll: () => Promise<void>;
  onReceiptCreated: (receipt: MaterialReceiptRecord) => Promise<void> | void;
  onReceiptsBatchCreated?: (
    receipts: MaterialReceiptRecord[]
  ) => Promise<void> | void;
}

type EntryMode = 'SINGLE' | 'MULTI';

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

function getTodayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function isValidIsoCalendarDate(raw: string): boolean {
  const clean = raw.trim();
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() + 1 === month &&
    dt.getUTCDate() === day
  );
}

function getS1Qty(item: {
  warehouseStockBalance?: number;
  stockBalance: number;
}): number {
  return item.warehouseStockBalance ?? item.stockBalance;
}

export const MaterialReceiptsView: React.FC<MaterialReceiptsViewProps> = ({
  pvcStock,
  plasticPartsStock,
  receipts,
  isLoadingStock,
  isLoadingReceipts,
  onRefreshAll,
  onReceiptCreated,
  onReceiptsBatchCreated,
}) => {
  const { getToken } = useAuth();

  const [entryMode, setEntryMode] = useState<EntryMode>('SINGLE');
  const [materialCategory, setMaterialCategory] =
    useState<IncomingMaterialCategory>('PVC');
  const [pvcDriveFilter, setPvcDriveFilter] = useState<'ALL' | DriveConfig>('ALL');
  const [selectedPvcId, setSelectedPvcId] = useState<number | null>(null);
  const [selectedPlasticPartId, setSelectedPlasticPartId] = useState<
    number | null
  >(null);

  // Multi-item selection: key = `${category}:${id}` -> quantity string
  const [multiQuantities, setMultiQuantities] = useState<
    Record<string, string>
  >({});

  const [quantityInput, setQuantityInput] = useState<string>('10');
  const [deliveryDate, setDeliveryDate] = useState<string>(() =>
    getTodayIsoDate()
  );
  const [supplier, setSupplier] = useState<string>('');
  const [notes, setNotes] = useState<string>('');

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<MaterialReceiptRecord | null>(
    null
  );
  const [lastBatchResult, setLastBatchResult] = useState<{
    receipts: MaterialReceiptRecord[];
    packages: IncomingMaterialBatchRecord[];
    totalQuantity: number;
  } | null>(null);

  const [historySearch, setHistorySearch] = useState<string>('');
  const [selectedReceiptIds, setSelectedReceiptIds] = useState<Set<number>>(
    () => new Set()
  );

  const isSubmittingRef = useRef<boolean>(false);
  const pendingOperationRef = useRef<{
    signature: string;
    key: string;
  } | null>(null);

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
      setSelectedPvcId(sortedPvcList[0].id);
    }
  }, [sortedPvcList, selectedPvcId]);

  useEffect(() => {
    if (plasticPartsStock.length === 0) return;
    if (!plasticPartsStock.some((pp) => pp.id === selectedPlasticPartId)) {
      setSelectedPlasticPartId(plasticPartsStock[0].id);
    }
  }, [plasticPartsStock, selectedPlasticPartId]);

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

  const parsedQuantity = useMemo(() => {
    const trimmed = quantityInput.trim();
    if (!/^\d+$/.test(trimmed)) return NaN;
    return Number(trimmed);
  }, [quantityInput]);

  // Multi-item active list and selected summary
  const multiSelectedLines = useMemo(() => {
    const lines: {
      key: string;
      materialCategory: IncomingMaterialCategory;
      productId: number | null;
      plasticPartId: number | null;
      reference: string;
      name: string;
      quantity: number;
      labelCount: number;
    }[] = [];

    for (const pvc of sortPvcByColor(pvcStock)) {
      const key = `PVC:${pvc.id}`;
      const raw = multiQuantities[key];
      if (raw === undefined) continue;
      const qty = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : 0;
      if (qty > 0 && qty <= 1_000_000) {
        lines.push({
          key,
          materialCategory: 'PVC',
          productId: pvc.id,
          plasticPartId: null,
          reference: pvc.reference,
          name: pvc.denomination,
          quantity: qty,
          labelCount: calculatePackageCountPreview(qty).length,
        });
      }
    }

    for (const part of plasticPartsStock) {
      const key = `PLASTIC_PART:${part.id}`;
      const raw = multiQuantities[key];
      if (raw === undefined) continue;
      const qty = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : 0;
      if (qty > 0 && qty <= 1_000_000) {
        lines.push({
          key,
          materialCategory: 'PLASTIC_PART',
          productId: null,
          plasticPartId: part.id,
          reference: part.code,
          name: part.name,
          quantity: qty,
          labelCount: calculatePackageCountPreview(qty).length,
        });
      }
    }

    return lines;
  }, [pvcStock, plasticPartsStock, multiQuantities]);

  const multiTotalQty = useMemo(
    () => multiSelectedLines.reduce((sum, l) => sum + l.quantity, 0),
    [multiSelectedLines]
  );

  const multiTotalLabels = useMemo(
    () => multiSelectedLines.reduce((sum, l) => sum + l.labelCount, 0),
    [multiSelectedLines]
  );

  const hasInvalidCheckedMultiRow = useMemo(() => {
    return Object.entries(multiQuantities).some(([, raw]) => {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) return true;
      const num = Number(trimmed);
      return !Number.isInteger(num) || num <= 0 || num > 1_000_000;
    });
  }, [multiQuantities]);

  const validationError = useMemo(() => {
    if (entryMode === 'MULTI') {
      if (Object.keys(multiQuantities).length === 0) {
        return 'Check at least one material reference on the left.';
      }
      if (hasInvalidCheckedMultiRow || multiSelectedLines.length === 0) {
        return 'Enter a whole quantity (at least 1 PCS) for every checked material.';
      }
      if (multiSelectedLines.length > 50) {
        return 'Maximum 50 references per multi-item delivery.';
      }
      if (!isValidIsoCalendarDate(deliveryDate)) {
        return 'Select a valid delivery date.';
      }
      return null;
    }

    if (!activeTarget) {
      return materialCategory === 'PVC'
        ? 'Select a PVC reference.'
        : 'Select a Plastic Part.';
    }
    if (
      !Number.isInteger(parsedQuantity) ||
      parsedQuantity <= 0 ||
      parsedQuantity > 1_000_000
    ) {
      return 'Enter a whole quantity of at least 1 PCS.';
    }
    if (!isValidIsoCalendarDate(deliveryDate)) {
      return 'Select a valid delivery date.';
    }
    return null;
  }, [
    entryMode,
    multiQuantities,
    hasInvalidCheckedMultiRow,
    multiSelectedLines.length,
    activeTarget,
    materialCategory,
    parsedQuantity,
    deliveryDate,
  ]);

  const canSubmit = !isSubmitting && validationError === null;

  const filteredReceipts = useMemo(() => {
    const q = historySearch.trim().toUpperCase();
    if (!q) return receipts.slice(0, 60);
    return receipts
      .filter(
        (r) =>
          r.referenceCode.toUpperCase().includes(q) ||
          (r.referenceName && r.referenceName.toUpperCase().includes(q)) ||
          (r.supplier && r.supplier.toUpperCase().includes(q)) ||
          (r.notes && r.notes.toUpperCase().includes(q)) ||
          r.createdBy.toUpperCase().includes(q) ||
          r.deliveryDate.toUpperCase().includes(q)
      )
      .slice(0, 60);
  }, [receipts, historySearch]);

  const printableFilteredReceipts = useMemo(
    () =>
      filteredReceipts.filter((r) => r.packages && r.packages.length > 0),
    [filteredReceipts]
  );

  const selectedCombinedBatches = useMemo(() => {
    const combined: IncomingMaterialBatchRecord[] = [];
    for (const r of filteredReceipts) {
      if (selectedReceiptIds.has(r.id) && r.packages && r.packages.length > 0) {
        combined.push(...r.packages);
      }
    }
    return combined;
  }, [filteredReceipts, selectedReceiptIds]);

  const allVisiblePrintableSelected =
    printableFilteredReceipts.length > 0 &&
    printableFilteredReceipts.every((r) => selectedReceiptIds.has(r.id));

  const toggleReceiptSelection = (id: number) => {
    setSelectedReceiptIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleSelectAllVisiblePrintable = () => {
    setSelectedReceiptIds((prev) => {
      const next = new Set(prev);
      if (allVisiblePrintableSelected) {
        for (const r of printableFilteredReceipts) {
          next.delete(r.id);
        }
      } else {
        for (const r of printableFilteredReceipts) {
          next.add(r.id);
        }
      }
      return next;
    });
  };

  const selectLatestTwelvePrintable = () => {
    const next = new Set<number>();
    for (const r of printableFilteredReceipts.slice(0, 12)) {
      next.add(r.id);
    }
    setSelectedReceiptIds(next);
  };

  const toggleMultiItem = (key: string, defaultQty = '100') => {
    setMultiQuantities((prev) => {
      const next = { ...prev };
      if (next[key] !== undefined) {
        delete next[key];
      } else {
        next[key] = defaultQty;
      }
      return next;
    });
    setSubmitError(null);
  };

  const setMultiItemQty = (key: string, value: string) => {
    setMultiQuantities((prev) => ({
      ...prev,
      [key]: value,
    }));
    setSubmitError(null);
  };

  const selectAllActiveForMultiSheet = () => {
    setMultiQuantities((prev) => {
      const next = { ...prev };
      if (materialCategory === 'PVC') {
        for (const pvc of sortedPvcList) {
          const key = `PVC:${pvc.id}`;
          if (!next[key]) next[key] = '100';
        }
      } else {
        for (const part of plasticPartsStock) {
          const key = `PLASTIC_PART:${part.id}`;
          if (!next[key]) next[key] = '100';
        }
      }
      return next;
    });
    setSubmitError(null);
  };

  const clearMultiSelection = () => {
    setMultiQuantities({});
    setSubmitError(null);
  };

  const handleStepQuantity = (delta: number) => {
    const base =
      Number.isInteger(parsedQuantity) && parsedQuantity > 0
        ? parsedQuantity
        : 0;
    const next = Math.min(1_000_000, Math.max(1, base + delta));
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
    const newKey = generateIdempotencyKey('rcpt');
    pendingOperationRef.current = { signature, key: newKey };
    return newKey;
  };

  const handleSubmitSingleReceipt = async () => {
    const cleanDeliveryDate = deliveryDate.trim();
    const cleanSupplier = supplier.trim() ? supplier.trim() : null;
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
      mode: 'SINGLE',
      materialCategory,
      productId: targetProductId,
      plasticPartId: targetPlasticPartId,
      quantity: parsedQuantity,
      deliveryDate: cleanDeliveryDate,
      supplier: cleanSupplier,
      notes: cleanNotes,
    });

    try {
      const token = await getToken();
      const response = await createMaterialReceipt(
        {
          materialCategory,
          productId: targetProductId,
          plasticPartId: targetPlasticPartId,
          reference: targetReference,
          quantity: parsedQuantity,
          deliveryDate: cleanDeliveryDate,
          supplier: cleanSupplier,
          notes: cleanNotes,
          idempotencyKey,
        },
        token
      );

      if (!response || response.success !== true || !response.receipt) {
        setSubmitError('Receipt was not confirmed. Please try again.');
        return;
      }

      pendingOperationRef.current = null;
      setLastBatchResult(null);
      setLastReceipt(response.receipt);
      setQuantityInput('10');
      setSupplier('');
      setNotes('');

      const newWarehouseBal =
        response.receipt.updatedWarehouseBalance ??
        response.receipt.updatedStockBalance;

      notifyToastSuccess(
        `Received +${response.receipt.quantity} PCS · ${response.receipt.referenceCode}`,
        `S1 Warehouse Stock: ${newWarehouseBal} PCS`
      );

      await onReceiptCreated(response.receipt);
    } catch (err: any) {
      const msg = err?.message || 'Unable to register material receipt.';
      setSubmitError(msg);
      notifyQrError('Receive Failed', msg);
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSubmitBatchReceipts = async () => {
    const cleanDeliveryDate = deliveryDate.trim();
    const cleanSupplier = supplier.trim() ? supplier.trim() : null;
    const cleanNotes = notes.trim() ? notes.trim() : null;

    const batchItems: BatchReceiptLineItemInput[] = multiSelectedLines.map(
      (line) => ({
        materialCategory: line.materialCategory,
        productId: line.productId,
        plasticPartId: line.plasticPartId,
        reference: line.reference,
        quantity: line.quantity,
      })
    );

    if (batchItems.length === 0) return;

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);

    const idempotencyKey = resolveOperationKey({
      mode: 'MULTI',
      items: batchItems,
      deliveryDate: cleanDeliveryDate,
      supplier: cleanSupplier,
      notes: cleanNotes,
    });

    try {
      const token = await getToken();
      const response = await createMaterialReceiptBatch(
        {
          items: batchItems,
          deliveryDate: cleanDeliveryDate,
          supplier: cleanSupplier,
          notes: cleanNotes,
          idempotencyKey,
        },
        token
      );

      if (!response || response.success !== true || !response.receipts) {
        setSubmitError('Multi-item receipt was not confirmed. Please try again.');
        return;
      }

      pendingOperationRef.current = null;
      setLastReceipt(null);
      setLastBatchResult({
        receipts: response.receipts,
        packages: response.packages,
        totalQuantity: response.totalQuantity,
      });
      setMultiQuantities({});
      setSupplier('');
      setNotes('');

      notifyToastSuccess(
        `Received ${response.receipts.length} references (+${response.totalQuantity} PCS)`,
        `${response.packages.length} QR labels ready to print on 1 A4 sheet.`
      );

      if (onReceiptsBatchCreated) {
        await onReceiptsBatchCreated(response.receipts);
      } else {
        for (const r of response.receipts) {
          await onReceiptCreated(r);
        }
      }
    } catch (err: any) {
      const msg =
        err?.message || 'Unable to register multi-item material receipt.';
      setSubmitError(msg);
      notifyQrError('Batch Receive Failed', msg);
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSubmitReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingRef.current || validationError !== null) return;
    if (entryMode === 'MULTI') {
      await handleSubmitBatchReceipts();
    } else {
      await handleSubmitSingleReceipt();
    }
  };

  const currentS1Balance = activeTarget ? getS1Qty(activeTarget) : 0;
  const projectedS1Balance =
    Number.isInteger(parsedQuantity) && parsedQuantity > 0
      ? currentS1Balance + parsedQuantity
      : currentS1Balance;

  const packagePreviewSizes = useMemo(
    () =>
      Number.isInteger(parsedQuantity) && parsedQuantity > 0
        ? calculatePackageCountPreview(parsedQuantity)
        : [],
    [parsedQuantity]
  );

  const activeLabelCountPreview =
    entryMode === 'MULTI' ? multiTotalLabels : packagePreviewSizes.length;
  const exceedsSingleA4Page =
    activeLabelCountPreview > INCOMING_MAX_LABELS_PER_A4_PAGE;

  const formatPackageSummaryText = (sizes: number[]): string => {
    if (sizes.length === 0) return '';
    if (sizes.length <= 4) {
      return sizes.map((q) => `${q}`).join(' + ') + ' PCS';
    }
    const fullCount = sizes.filter((q) => q === 100).length;
    const remainder = sizes.find((q) => q < 100);
    return remainder
      ? `${fullCount}×100 + ${remainder} PCS`
      : `${fullCount}×100 PCS`;
  };

  const handlePrintBatchLabels = async (
    batches: IncomingMaterialBatchRecord[]
  ) => {
    if (!batches || batches.length === 0) {
      notifyQrError(
        'No Labels Found',
        'No generated package QR labels were selected.'
      );
      return;
    }

    const totalPages = Math.ceil(
      batches.length / INCOMING_MAX_LABELS_PER_A4_PAGE
    );
    let allowOverflow = false;
    if (batches.length > INCOMING_MAX_LABELS_PER_A4_PAGE) {
      const confirmed = await confirmIncomingQrOverflowPrint({
        labelCount: batches.length,
        singlePageLimit: INCOMING_MAX_LABELS_PER_A4_PAGE,
        pageCount: totalPages,
      });
      if (!confirmed) return;
      allowOverflow = true;
    }

    try {
      const { openAndDownloadIncomingQrPdf } = await import(
        '../../lib/incomingQrPdf.ts'
      );
      const result = openAndDownloadIncomingQrPdf(batches, {
        allowMultiPageOverflow: allowOverflow,
      });
      notifyToastSuccess(
        `Ready to Print ${result.labelCount} QR Label${result.labelCount === 1 ? '' : 's'} (30×30mm)`,
        `Print at 100% / Actual Size on A4 (${result.pageCount} ${result.pageCount === 1 ? 'page' : 'pages'}).`
      );
    } catch (err: any) {
      notifyQrError(
        'Print Failed',
        err?.message || 'Unable to generate incoming QR labels PDF.'
      );
    }
  };

  const isRefreshingAny = isLoadingStock || isLoadingReceipts;

  return (
    <div className="space-y-5">
      {/* Clean Material Category + Single/Multi-Sheet Bar */}
      <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
            {(
              [
                {
                  id: 'SINGLE' as EntryMode,
                  label: 'Single Item',
                },
                {
                  id: 'MULTI' as EntryMode,
                  label: 'Multi-Item (1 Sheet)',
                },
              ] as const
            ).map((mode) => (
              <button
                key={mode.id}
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  setEntryMode(mode.id);
                  setSubmitError(null);
                }}
                className={`px-3.5 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1.5 ${
                  entryMode === mode.id
                    ? 'bg-[#1E162B] text-white'
                    : 'text-slate-600 hover:text-[#7F58AF]'
                }`}
              >
                {mode.id === 'MULTI' && (
                  <Layers className="w-3.5 h-3.5 text-[#FEB326]" />
                )}
                <span>{mode.label}</span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
            {(
              [
                {
                  id: 'PVC' as IncomingMaterialCategory,
                  label: `PVC (${pvcStock.length})`,
                },
                {
                  id: 'PLASTIC_PART' as IncomingMaterialCategory,
                  label: `Plastic Parts (${plasticPartsStock.length})`,
                },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-[#1E162B]">
              {entryMode === 'MULTI'
                ? '1. Select Materials & Quantities (Prints on 1 A4 Sheet)'
                : '1. Select Incoming Material'}
            </h2>

            {entryMode === 'MULTI' && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={selectAllActiveForMultiSheet}
                  className="px-3 py-1.5 rounded-lg bg-[#7F58AF] hover:bg-[#6B469B] text-white text-[11px] font-bold cursor-pointer whitespace-nowrap"
                >
                  Select All {materialCategory === 'PVC' ? sortedPvcList.length : plasticPartsStock.length} × 100 PCS
                </button>
                {Object.keys(multiQuantities).length > 0 && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={clearMultiSelection}
                    className="px-2.5 py-1.5 rounded-lg bg-[#FAF9F6] border border-[#7F58AF]/25 text-slate-600 hover:text-[#1E162B] text-[11px] font-bold cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
          </div>

          {entryMode === 'MULTI' ? (
            materialCategory === 'PVC' ? (
              sortedPvcList.length === 0 ? (
                <div className="py-10 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
                  {isLoadingStock ? 'Loading PVC catalogue...' : 'No PVC references found.'}
                </div>
              ) : (
                <div className="space-y-2">
                  {sortedPvcList.map((pvc) => {
                    const key = `PVC:${pvc.id}`;
                    const rawQty = multiQuantities[key];
                    const isChecked = rawQty !== undefined;
                    const numericQty =
                      isChecked && /^\d+$/.test(rawQty.trim())
                        ? Number(rawQty.trim())
                        : 0;
                    const labelCount =
                      numericQty > 0
                        ? calculatePackageCountPreview(numericQty).length
                        : 0;

                    return (
                      <div
                        key={pvc.id}
                        className={`flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 p-3 rounded-xl border-2 transition-colors ${
                          isChecked
                            ? 'border-[#7F58AF] bg-[#7F58AF]/[0.04]'
                            : 'border-[#7F58AF]/15 bg-white hover:border-[#7F58AF]/40'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => toggleMultiItem(key, '100')}
                          className="flex items-center gap-3 text-left min-w-0 flex-1 cursor-pointer"
                        >
                          {isChecked ? (
                            <CheckSquare className="w-5 h-5 text-[#7F58AF] shrink-0" />
                          ) : (
                            <Square className="w-5 h-5 text-slate-300 shrink-0" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-extrabold font-mono text-[#1E162B]">
                                {pvc.reference}
                              </span>
                              <span className="text-[10px] font-bold uppercase text-[#7F58AF]">
                                {pvc.color}
                              </span>
                              <span className="text-[10px] font-mono text-slate-500">
                                {pvc.driveConfig} · {pvc.side === 'DRIVER' ? 'DRV' : 'PSG'}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-600 truncate">
                              {pvc.denomination} · S1: {getS1Qty(pvc)} PCS
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-2 shrink-0 ml-8 sm:ml-0">
                          {isChecked ? (
                            <>
                              <input
                                type="number"
                                min={1}
                                max={1000000}
                                step={1}
                                disabled={isSubmitting}
                                value={rawQty}
                                onChange={(e) => setMultiItemQty(key, e.target.value)}
                                aria-label={`Quantity for ${pvc.reference}`}
                                className="w-24 text-center py-1.5 px-2 text-sm font-extrabold font-mono tabular-nums text-[#1E162B] bg-white border border-[#7F58AF]/40 rounded-lg focus:outline-none focus:border-[#7F58AF]"
                              />
                              <span className="text-[11px] font-mono text-slate-500 w-16 text-right">
                                {labelCount > 0
                                  ? `${labelCount} QR`
                                  : 'Invalid'}
                              </span>
                            </>
                          ) : (
                            <span className="text-[11px] font-mono text-slate-400">
                              Click to include
                            </span>
                          )}
                        </div>
                      </div>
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
              <div className="space-y-2">
                {plasticPartsStock.map((part) => {
                  const key = `PLASTIC_PART:${part.id}`;
                  const rawQty = multiQuantities[key];
                  const isChecked = rawQty !== undefined;
                  const numericQty =
                    isChecked && /^\d+$/.test(rawQty.trim())
                      ? Number(rawQty.trim())
                      : 0;
                  const labelCount =
                    numericQty > 0
                      ? calculatePackageCountPreview(numericQty).length
                      : 0;

                  return (
                    <div
                      key={part.id}
                      className={`flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 p-3 rounded-xl border-2 transition-colors ${
                        isChecked
                          ? 'border-[#7F58AF] bg-[#7F58AF]/[0.04]'
                          : 'border-[#7F58AF]/15 bg-white hover:border-[#7F58AF]/40'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => toggleMultiItem(key, '100')}
                        className="flex items-center gap-3 text-left min-w-0 flex-1 cursor-pointer"
                      >
                        {isChecked ? (
                          <CheckSquare className="w-5 h-5 text-[#7F58AF] shrink-0" />
                        ) : (
                          <Square className="w-5 h-5 text-slate-300 shrink-0" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-extrabold font-mono text-[#1E162B]">
                              {part.code}
                            </span>
                            <span className="text-[10px] font-mono text-slate-500">
                              {part.driveConfig} · {part.side}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-600 truncate">
                            {part.name} · S1: {getS1Qty(part)} PCS
                          </p>
                        </div>
                      </button>

                      <div className="flex items-center gap-2 shrink-0 ml-8 sm:ml-0">
                        {isChecked ? (
                          <>
                            <input
                              type="number"
                              min={1}
                              max={1000000}
                              step={1}
                              disabled={isSubmitting}
                              value={rawQty}
                              onChange={(e) => setMultiItemQty(key, e.target.value)}
                              aria-label={`Quantity for ${part.code}`}
                              className="w-24 text-center py-1.5 px-2 text-sm font-extrabold font-mono tabular-nums text-[#1E162B] bg-white border border-[#7F58AF]/40 rounded-lg focus:outline-none focus:border-[#7F58AF]"
                            />
                            <span className="text-[11px] font-mono text-slate-500 w-16 text-right">
                              {labelCount > 0 ? `${labelCount} QR` : 'Invalid'}
                            </span>
                          </>
                        ) : (
                          <span className="text-[11px] font-mono text-slate-400">
                            Click to include
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : materialCategory === 'PVC' ? (
            sortedPvcList.length === 0 ? (
              <div className="py-10 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
                {isLoadingStock ? 'Loading PVC catalogue...' : 'No PVC references found.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {sortedPvcList.map((pvc) => {
                  const isSelected = pvc.id === selectedPvcId;
                  const s1Qty = getS1Qty(pvc);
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
                        <span className="text-slate-500">S1 Warehouse</span>
                        <span className="font-bold text-[#1E162B]">
                          {s1Qty} PCS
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
                      <span className="text-slate-500">S1 Warehouse</span>
                      <span className="font-bold text-[#1E162B]">
                        {getS1Qty(part)} PCS
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Receive Delivery Form */}
        <div className="xl:col-span-5 xl:sticky xl:top-4">
          <form
            onSubmit={handleSubmitReceipt}
            className="bg-white border-2 border-[#7F58AF] rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-[#7F58AF]/15 pb-3">
              <h2 className="text-sm font-bold text-[#1E162B]">
                {entryMode === 'MULTI'
                  ? '2. Receive Selected into S1 Warehouse'
                  : '2. Receive into S1 Warehouse'}
              </h2>
              <span className="text-xs font-semibold text-[#7F58AF]">
                {entryMode === 'MULTI'
                  ? `${multiSelectedLines.length} selected`
                  : materialCategory === 'PVC'
                  ? 'PVC'
                  : 'Plastic Part'}
              </span>
            </div>

            {entryMode === 'MULTI' ? (
              multiSelectedLines.length > 0 ? (
                <div className="p-3.5 rounded-xl bg-[#FAF9F6] border border-[#7F58AF]/20 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-[#1E162B]">
                      {multiSelectedLines.length} material{' '}
                      {multiSelectedLines.length === 1 ? 'reference' : 'references'}
                    </span>
                    <span className="font-mono font-extrabold text-[#7F58AF]">
                      +{multiTotalQty} PCS total
                    </span>
                  </div>

                  <div className="max-h-32 overflow-y-auto divide-y divide-[#7F58AF]/10 text-[11px] font-mono">
                    {multiSelectedLines.map((line) => (
                      <div
                        key={line.key}
                        className="py-1 flex items-center justify-between gap-2"
                      >
                        <span className="font-bold text-[#1E162B] truncate">
                          {line.reference}
                        </span>
                        <span className="text-slate-600 shrink-0">
                          {line.quantity} PCS ({line.labelCount} QR)
                        </span>
                      </div>
                    ))}
                  </div>

                  <div
                    className={`px-3 py-2 rounded-lg border text-[11px] font-mono ${
                      exceedsSingleA4Page
                        ? 'bg-[#FEB326]/15 border-[#FEB326] text-[#1E162B]'
                        : 'bg-white border-[#7F58AF]/20 text-slate-600'
                    }`}
                  >
                    <span className="font-bold text-[#1E162B]">
                      {multiTotalLabels} QR{' '}
                      {multiTotalLabels === 1 ? 'label' : 'labels'}
                    </span>{' '}
                    · 30×30mm ·{' '}
                    {exceedsSingleA4Page ? (
                      <span className="font-bold text-[#B45309]">
                        Exceeds 1 A4 page ({INCOMING_MAX_LABELS_PER_A4_PAGE} max —{' '}
                        {Math.ceil(
                          multiTotalLabels / INCOMING_MAX_LABELS_PER_A4_PAGE
                        )}{' '}
                        A4 sheets)
                      </span>
                    ) : (
                      <span className="font-bold text-emerald-700">
                        All on 1 A4 sheet
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="py-6 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
                  Check materials on the left (e.g. click &ldquo;Select All × 100 PCS&rdquo;) to generate one combined A4 QR sheet.
                </div>
              )
            ) : (
              <>
                {activeTarget ? (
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
                          <p className="text-base font-extrabold font-mono tabular-nums text-[#1E162B] truncate">
                            {selectedPvc.reference}
                          </p>
                          <p className="text-xs font-semibold text-slate-600 truncate">
                            {selectedPvc.denomination} · {selectedPvc.color}
                          </p>
                          <p className="text-xs font-mono text-[#7F58AF] font-bold mt-0.5">
                            S1 Current: {currentS1Balance} PCS → New: {projectedS1Balance} PCS
                          </p>
                        </div>
                      </>
                    ) : selectedPlasticPart ? (
                      <>
                        <Package className="w-6 h-6 text-[#7F58AF] shrink-0" />
                        <div className="min-w-0 flex-1">
                          <p className="text-base font-extrabold font-mono tabular-nums text-[#1E162B] truncate">
                            {selectedPlasticPart.code}
                          </p>
                          <p className="text-xs font-semibold text-slate-600 truncate">
                            {selectedPlasticPart.name}
                          </p>
                          <p className="text-xs font-mono text-[#7F58AF] font-bold mt-0.5">
                            S1 Current: {currentS1Balance} PCS → New: {projectedS1Balance} PCS
                          </p>
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : (
                  <div className="py-6 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl border border-dashed border-[#7F58AF]/25">
                    Select a material on the left.
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="pomos-receipt-quantity"
                      className="text-xs font-bold text-[#1E162B] uppercase"
                    >
                      Quantity (PCS)
                    </label>
                    <div className="flex items-center gap-1.5">
                      {[10, 25, 50, 100].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => {
                            setQuantityInput(String(preset));
                            setSubmitError(null);
                          }}
                          className={`px-2 py-0.5 text-[11px] font-mono font-bold rounded-md border transition-colors cursor-pointer ${
                            quantityInput.trim() === String(preset)
                              ? 'bg-[#7F58AF] text-white border-[#7F58AF]'
                              : 'bg-[#FAF9F6] text-[#7F58AF] border-[#7F58AF]/25 hover:bg-[#7F58AF]/15'
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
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
                      id="pomos-receipt-quantity"
                      type="number"
                      min={1}
                      max={1000000}
                      step={1}
                      required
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
                      disabled={isSubmitting || parsedQuantity >= 1_000_000}
                      onClick={() => handleStepQuantity(1)}
                      aria-label="Increase quantity by 1"
                      className="p-3 rounded-xl bg-[#FAF9F6] hover:bg-[#64C5EB]/25 border border-[#7F58AF]/25 text-[#1E162B] cursor-pointer disabled:opacity-40"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>

                  {packagePreviewSizes.length > 0 && (
                    <div
                      className={`px-3 py-2 rounded-xl border text-[11px] font-mono ${
                        exceedsSingleA4Page
                          ? 'bg-[#FEB326]/15 border-[#FEB326] text-[#1E162B]'
                          : 'bg-[#FAF9F6] border-[#7F58AF]/20 text-slate-600'
                      }`}
                    >
                      <span className="font-bold text-[#1E162B]">
                        {packagePreviewSizes.length} QR{' '}
                        {packagePreviewSizes.length === 1 ? 'label' : 'labels'}
                      </span>{' '}
                      ({formatPackageSummaryText(packagePreviewSizes)}) · 30×30mm ·{' '}
                      {exceedsSingleA4Page ? (
                        <span className="font-bold text-[#B45309]">
                          Exceeds 1 A4 page limit ({INCOMING_MAX_LABELS_PER_A4_PAGE} max at 30×30mm — will use{' '}
                          {Math.ceil(
                            packagePreviewSizes.length /
                              INCOMING_MAX_LABELS_PER_A4_PAGE
                          )}{' '}
                          A4 sheets without shrinking)
                        </span>
                      ) : (
                        <span>1 A4 page</span>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="pomos-receipt-delivery-date"
                  className="text-xs font-bold text-[#1E162B] uppercase block mb-1"
                >
                  Delivery Date
                </label>
                <input
                  id="pomos-receipt-delivery-date"
                  type="date"
                  required
                  disabled={isSubmitting}
                  value={deliveryDate}
                  onChange={(e) => {
                    setDeliveryDate(e.target.value);
                    setSubmitError(null);
                  }}
                  className="w-full px-3 py-2 text-xs font-mono font-bold text-[#1E162B] bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                />
              </div>

              <div>
                <label
                  htmlFor="pomos-receipt-supplier"
                  className="text-xs font-bold text-[#1E162B] uppercase block mb-1"
                >
                  Supplier (Optional)
                </label>
                <input
                  id="pomos-receipt-supplier"
                  type="text"
                  maxLength={120}
                  disabled={isSubmitting}
                  value={supplier}
                  onChange={(e) => {
                    setSupplier(e.target.value);
                    setSubmitError(null);
                  }}
                  placeholder="Supplier or delivery slip"
                  className="w-full px-3 py-2 text-xs font-medium text-[#1E162B] bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="pomos-receipt-notes"
                className="text-xs font-bold text-[#1E162B] uppercase block mb-1"
              >
                Note (Optional)
              </label>
              <input
                id="pomos-receipt-notes"
                type="text"
                maxLength={500}
                disabled={isSubmitting}
                value={notes}
                onChange={(e) => {
                  setNotes(e.target.value);
                  setSubmitError(null);
                }}
                placeholder="Truck, pallet, or delivery note"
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
                  ? 'SAVING RECEIPTS...'
                  : entryMode === 'MULTI'
                  ? multiSelectedLines.length > 0
                    ? `RECEIVE ${multiSelectedLines.length} ITEMS (+${multiTotalQty} PCS)`
                    : 'RECEIVE SELECTED TO S1'
                  : Number.isInteger(parsedQuantity) && parsedQuantity > 0
                  ? `RECEIVE TO S1 (+${parsedQuantity} PCS)`
                  : 'RECEIVE TO S1'}
              </span>
              <ArrowRight className="w-4 h-4 text-[#FEB326]" />
            </button>

            {lastBatchResult && (
              <div
                role="status"
                className="p-3.5 rounded-xl bg-[#64C5EB]/15 border border-[#64C5EB]/60 space-y-2.5 text-xs text-[#1E162B]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-[#7F58AF]" />
                    <span>
                      Received {lastBatchResult.receipts.length} references (+
                      {lastBatchResult.totalQuantity} PCS)
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastBatchResult(null)}
                    className="text-[#7F58AF] font-bold hover:underline cursor-pointer"
                  >
                    Hide
                  </button>
                </div>

                <div className="font-mono text-[11px] text-slate-700">
                  <strong>{lastBatchResult.packages.length}</strong> QR{' '}
                  {lastBatchResult.packages.length === 1 ? 'label' : 'labels'}{' '}
                  (30×30mm) ·{' '}
                  {lastBatchResult.packages.length <=
                  INCOMING_MAX_LABELS_PER_A4_PAGE
                    ? 'All on 1 A4 sheet'
                    : `${Math.ceil(
                        lastBatchResult.packages.length /
                          INCOMING_MAX_LABELS_PER_A4_PAGE
                      )} A4 sheets`}
                </div>

                {lastBatchResult.packages.length > 0 && (
                  <div className="pt-2 border-t border-[#64C5EB]/40 space-y-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        void handlePrintBatchLabels(lastBatchResult.packages)
                      }
                      className="w-full py-2.5 px-4 rounded-xl bg-[#1E162B] hover:bg-[#312445] text-white font-extrabold text-xs tracking-wider uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Printer className="w-4 h-4 text-[#FEB326]" />
                      <span>
                        PRINT QR LABELS ON 1 SHEET ({lastBatchResult.packages.length} × 30×30mm)
                      </span>
                    </button>

                    <p className="text-[10px] font-mono text-slate-600 text-center">
                      Print PDF at <strong>100% / Actual Size</strong> on A4 for exact 30mm × 30mm labels.
                    </p>
                  </div>
                )}
              </div>
            )}

            {lastReceipt && (
              <div
                role="status"
                className="p-3.5 rounded-xl bg-[#64C5EB]/15 border border-[#64C5EB]/60 space-y-2.5 text-xs text-[#1E162B]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-[#7F58AF]" />
                    <span>
                      Received +{lastReceipt.quantity} PCS ({lastReceipt.referenceCode})
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setLastReceipt(null)}
                    className="text-[#7F58AF] font-bold hover:underline cursor-pointer"
                  >
                    Hide
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-700">
                  <span>
                    S1 Warehouse Stock:{' '}
                    <strong>
                      {lastReceipt.updatedWarehouseBalance ??
                        lastReceipt.updatedStockBalance}{' '}
                      PCS
                    </strong>
                  </span>
                  {lastReceipt.packages && lastReceipt.packages.length > 0 && (
                    <span>
                      <strong>{lastReceipt.packages.length}</strong> QR{' '}
                      {lastReceipt.packages.length === 1 ? 'label' : 'labels'} (30×30mm)
                    </span>
                  )}
                </div>

                {lastReceipt.packages && lastReceipt.packages.length > 0 && (
                  <div className="pt-2 border-t border-[#64C5EB]/40 space-y-1.5">
                    {lastReceipt.packages.length >
                      INCOMING_MAX_LABELS_PER_A4_PAGE && (
                      <p className="text-[11px] font-semibold text-[#B45309] bg-[#FEB326]/20 border border-[#FEB326] rounded-lg px-2.5 py-1.5">
                        Warning: {lastReceipt.packages.length} labels exceed 1 A4
                        page ({INCOMING_MAX_LABELS_PER_A4_PAGE} labels max at
                        30×30mm). No labels will be omitted or shrunk;{' '}
                        {Math.ceil(
                          lastReceipt.packages.length /
                            INCOMING_MAX_LABELS_PER_A4_PAGE
                        )}{' '}
                        A4 sheets are required.
                      </p>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        void handlePrintBatchLabels(lastReceipt.packages ?? [])
                      }
                      className="w-full py-2.5 px-4 rounded-xl bg-[#1E162B] hover:bg-[#312445] text-white font-extrabold text-xs tracking-wider uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Printer className="w-4 h-4 text-[#FEB326]" />
                      <span>
                        PRINT QR LABELS ({lastReceipt.packages.length} × 30×30mm)
                      </span>
                    </button>

                    <p className="text-[10px] font-mono text-slate-600 text-center">
                      Print PDF at <strong>100% / Actual Size</strong> on A4 for exact 30mm × 30mm labels.
                    </p>
                  </div>
                )}
              </div>
            )}
          </form>
        </div>
      </div>

      {/* Recent Receipts List with Combined A4 Sheet Printing */}
      <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-bold text-[#1E162B]">
              Recent Deliveries into S1 ({filteredReceipts.length})
            </h2>

            {printableFilteredReceipts.length > 1 && (
              <button
                type="button"
                onClick={selectLatestTwelvePrintable}
                className="px-2.5 py-1 rounded-lg bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 text-[11px] font-bold text-[#7F58AF] cursor-pointer whitespace-nowrap"
              >
                Select Latest {Math.min(12, printableFilteredReceipts.length)}
              </button>
            )}

            {selectedReceiptIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedReceiptIds(new Set())}
                className="px-2.5 py-1 rounded-lg bg-[#FAF9F6] border border-slate-200 text-[11px] font-bold text-slate-500 hover:text-[#1E162B] cursor-pointer"
              >
                Clear ({selectedReceiptIds.size})
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {selectedCombinedBatches.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  void handlePrintBatchLabels(selectedCombinedBatches)
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#1E162B] hover:bg-[#312445] text-white text-xs font-extrabold tracking-wide cursor-pointer whitespace-nowrap"
              >
                <Printer className="w-3.5 h-3.5 text-[#FEB326]" />
                <span>
                  Print Combined A4 ({selectedCombinedBatches.length}{' '}
                  {selectedCombinedBatches.length === 1 ? 'label' : 'labels'})
                </span>
              </button>
            )}

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                placeholder="Search reference or supplier..."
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
        </div>

        {isLoadingReceipts && receipts.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">
            Loading recent deliveries...
          </p>
        ) : filteredReceipts.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">
            No deliveries recorded yet.
          </p>
        ) : (
          <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                  <th className="py-2.5 px-3 w-9">
                    <button
                      type="button"
                      disabled={printableFilteredReceipts.length === 0}
                      onClick={toggleSelectAllVisiblePrintable}
                      aria-label="Select all visible printable deliveries"
                      className="text-[#7F58AF] disabled:opacity-30 cursor-pointer flex items-center"
                    >
                      {allVisiblePrintableSelected ? (
                        <CheckSquare className="w-4 h-4" />
                      ) : (
                        <Square className="w-4 h-4" />
                      )}
                    </button>
                  </th>
                  <th className="py-2.5 px-3.5">Delivery Date</th>
                  <th className="py-2.5 px-3.5">Item</th>
                  <th className="py-2.5 px-3.5 text-right">Quantity</th>
                  <th className="py-2.5 px-3.5">Supplier &amp; Note</th>
                  <th className="py-2.5 px-3.5">By</th>
                  <th className="py-2.5 px-3.5 text-right">QR Labels</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                {filteredReceipts.map((r) => {
                  const hasPackages = Boolean(r.packages && r.packages.length > 0);
                  const pkgCount = r.packages?.length ?? r.packageCount ?? 0;
                  const isChecked = selectedReceiptIds.has(r.id);

                  return (
                    <tr
                      key={r.id}
                      className={
                        isChecked ? 'bg-[#7F58AF]/[0.04]' : 'hover:bg-[#FAF9F6]'
                      }
                    >
                      <td className="py-2.5 px-3">
                        {hasPackages ? (
                          <button
                            type="button"
                            onClick={() => toggleReceiptSelection(r.id)}
                            aria-label={`Select delivery ${r.referenceCode} for combined print`}
                            className="text-[#7F58AF] cursor-pointer flex items-center"
                          >
                            {isChecked ? (
                              <CheckSquare className="w-4 h-4" />
                            ) : (
                              <Square className="w-4 h-4 text-slate-300" />
                            )}
                          </button>
                        ) : (
                          <span className="text-slate-300 font-mono">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {r.deliveryDate}
                      </td>
                      <td className="py-2.5 px-3.5">
                        <span className="font-mono font-bold text-[#1E162B]">
                          {r.referenceCode}
                        </span>
                        <span className="text-slate-500 ml-2">
                          {r.materialCategory === 'PVC' ? 'PVC' : 'Plastic Part'}
                          {r.referenceName ? ` · ${r.referenceName}` : ''}
                        </span>
                      </td>
                      <td className="py-2.5 px-3.5 text-right font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                        +{r.quantity} PCS
                      </td>
                      <td className="py-2.5 px-3.5 text-slate-600 max-w-[240px] truncate">
                        {r.supplier || r.notes
                          ? [r.supplier, r.notes].filter(Boolean).join(' · ')
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono text-slate-600 whitespace-nowrap">
                        {r.createdBy}
                      </td>
                      <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                        {hasPackages ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handlePrintBatchLabels(r.packages ?? [])
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#1E162B] hover:bg-[#312445] text-white text-[11px] font-bold cursor-pointer"
                          >
                            <Printer className="w-3 h-3 text-[#FEB326]" />
                            <span>Print ({pkgCount})</span>
                          </button>
                        ) : (
                          <span className="text-slate-400 font-mono">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
