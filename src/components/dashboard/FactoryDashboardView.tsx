import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Package,
  PackagePlus,
  RefreshCw,
  Warehouse,
} from 'lucide-react';
import {
  IncomingMaterialCategory,
  MaterialReceiptRecord,
  MaterialTransferRecord,
  PlasticPartWithStock,
  ProductionEntryRecord,
  ProductWithStock,
  PvcProductWithStock,
  StockMovementHistoryRecord,
  StockTransactionType,
} from '../../types/index.ts';
import { StockStageTab } from '../stock/StockCatalogueViews.tsx';

export interface TraceabilityDrilldownSeed {
  tab: 'pieces' | 'batches' | 'history';
  searchQuery?: string;
  dateMode?: 'TODAY' | 'ALL';
  actionFilter?: 'ALL' | StockTransactionType;
  seq: number;
}

interface FactoryDashboardViewProps {
  isManager: boolean;
  isLoading: boolean;
  errorMessage: string | null;
  products: ProductWithStock[];
  pvcStock: PvcProductWithStock[];
  plasticPartsStock: PlasticPartWithStock[];
  recentEntries: ProductionEntryRecord[];
  materialTransfers: MaterialTransferRecord[];
  materialReceipts: MaterialReceiptRecord[];
  recentMovements: StockMovementHistoryRecord[];
  onRefresh: () => void;
  onOpenStockStage: (stage: StockStageTab, searchQuery?: string) => void;
  onOpenTransfer: (target: {
    category: IncomingMaterialCategory;
    productId?: number | null;
    plasticPartId?: number | null;
  }) => void;
  onOpenProduce: () => void;
  onOpenReceive?: () => void;
  onOpenTraceability?: (seed: TraceabilityDrilldownSeed) => void;
}

interface LowStockWatchItem {
  key: string;
  category: IncomingMaterialCategory;
  productId?: number;
  plasticPartId?: number;
  reference: string;
  shortName: string;
  s1: number;
  s2: number;
  severity: 1 | 2 | 3 | 4;
  targetStage: 'S1' | 'S2';
  tag: string;
}

const S2_LOW_THRESHOLD = 10;
const S1_LOW_THRESHOLD = 25;

function getS1Qty(item: {
  warehouseStockBalance?: number;
  stockBalance: number;
}): number {
  return item.warehouseStockBalance ?? item.stockBalance;
}

function getS2Qty(item: { productionLineStockBalance?: number }): number {
  return item.productionLineStockBalance ?? 0;
}

function formatShortUtc(rawIso: string): string {
  const dt = new Date(rawIso);
  if (Number.isNaN(dt.getTime())) return rawIso;
  return dt.toISOString().replace('T', ' ').slice(5, 16);
}

function formatAxisDay(isoDate: string): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate.slice(5);
  return dt.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function getMovementShortLabel(m: StockMovementHistoryRecord): string {
  if (
    m.movementType === 'PVC_RECEIPT' ||
    m.movementType === 'PLASTIC_PART_RECEIPT' ||
    m.transactionType === 'RECEIPT'
  ) {
    return 'Received';
  }
  if (
    m.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ||
    m.transactionType === 'TRANSFER'
  ) {
    return 'S1 → S2';
  }
  if (
    m.movementType === 'PRODUCTION_IN' ||
    m.movementType === 'FINISHED_PRODUCT_CREATION' ||
    m.movementType === 'PVC_CONSUMPTION' ||
    m.movementType === 'PLASTIC_PART_CONSUMPTION' ||
    m.transactionType === 'PRODUCTION'
  ) {
    return 'Produced';
  }
  return 'Adjusted';
}

interface MiniRingProps {
  percent: number;
  strokeColor: string;
  trackColor?: string;
  textColor?: string;
  label: string;
}

const MiniRing: React.FC<MiniRingProps> = ({
  percent,
  strokeColor,
  trackColor = '#E9E5F3',
  textColor = '#1E162B',
  label,
}) => {
  const clamped = Math.max(0, Math.min(100, percent));
  const r = 18;
  const c = 2 * Math.PI * r;
  const offset = c - (clamped / 100) * c;

  return (
    <div className="relative w-12 h-12 shrink-0 flex items-center justify-center">
      <svg className="w-12 h-12 -rotate-90" viewBox="0 0 44 44" aria-hidden="true">
        <circle
          cx="22"
          cy="22"
          r={r}
          fill="none"
          stroke={trackColor}
          strokeWidth="4"
        />
        <circle
          cx="22"
          cy="22"
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={offset}
        />
      </svg>
      <span
        className="absolute text-[10px] font-mono tabular-nums font-bold"
        style={{ color: textColor }}
      >
        {label}
      </span>
    </div>
  );
};

function buildSmoothPath(points: { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cx = (p0.x + p1.x) / 2;
    d += ` C ${cx} ${p0.y}, ${cx} ${p1.y}, ${p1.x} ${p1.y}`;
  }
  return d;
}

export const FactoryDashboardView: React.FC<FactoryDashboardViewProps> = React.memo(({
  isManager,
  isLoading,
  errorMessage,
  products,
  pvcStock,
  plasticPartsStock,
  recentEntries,
  materialTransfers,
  materialReceipts,
  recentMovements,
  onRefresh,
  onOpenStockStage,
  onOpenTransfer,
  onOpenProduce,
  onOpenReceive,
  onOpenTraceability,
}) => {
  const [chartMode, setChartMode] = useState<'trend' | 'stages'>('stages');
  const [lowStockScope, setLowStockScope] = useState<'ALL' | 'S2' | 'S1'>(
    'ALL'
  );
  const [hoveredChartIdx, setHoveredChartIdx] = useState<number | null>(null);
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);

  // 1. Live S1 / S2 / S3 Stock Totals
  const stageStats = useMemo(() => {
    const s1Pvc = pvcStock.reduce((s, p) => s + getS1Qty(p), 0);
    const s1Plastic = plasticPartsStock.reduce((s, pp) => s + getS1Qty(pp), 0);
    const s1Total = s1Pvc + s1Plastic;
    const s1StockedCount =
      pvcStock.filter((p) => getS1Qty(p) > 0).length +
      plasticPartsStock.filter((pp) => getS1Qty(pp) > 0).length;

    const s2Pvc = pvcStock.reduce((s, p) => s + getS2Qty(p), 0);
    const s2Plastic = plasticPartsStock.reduce((s, pp) => s + getS2Qty(pp), 0);
    const s2Total = s2Pvc + s2Plastic;

    const plasticByCode = new Map(
      plasticPartsStock.map((pp) => [pp.code.toUpperCase(), getS2Qty(pp)])
    );
    let buildableRefCount = 0;
    for (const pvc of pvcStock) {
      const pvcLine = getS2Qty(pvc);
      const ppLine =
        plasticByCode.get((pvc.compatiblePlasticPartCode || '').toUpperCase()) ??
        0;
      if (Math.min(pvcLine, ppLine) > 0) {
        buildableRefCount += 1;
      }
    }

    const s3Total = products.reduce((s, p) => s + p.stockBalance, 0);
    const s3Lhd = products
      .filter((p) => p.denomination.toUpperCase().includes('LHD'))
      .reduce((s, p) => s + p.stockBalance, 0);
    const s3Rhd = products
      .filter((p) => p.denomination.toUpperCase().includes('RHD'))
      .reduce((s, p) => s + p.stockBalance, 0);
    const s3StockedCount = products.filter((p) => p.stockBalance > 0).length;

    return {
      s1Pvc,
      s1Plastic,
      s1Total,
      s1StockedCount,
      s2Pvc,
      s2Plastic,
      s2Total,
      buildableRefCount,
      readinessPct:
        pvcStock.length > 0
          ? Math.round((buildableRefCount / pvcStock.length) * 100)
          : 0,
      s3Total,
      s3Lhd,
      s3Rhd,
      s3StockedCount,
    };
  }, [pvcStock, plasticPartsStock, products]);

  // 2. Today Totals
  const todayStats = useMemo(() => {
    const todayTransfers = materialTransfers.filter(
      (t) => t.createdAt.slice(0, 10) === todayIso
    );
    const transferredQty = todayTransfers.reduce((s, t) => s + t.quantity, 0);

    const todayProdEntries = recentEntries.filter(
      (e) =>
        e.movementType === 'PRODUCTION_IN' &&
        e.quantity > 0 &&
        e.createdAt.slice(0, 10) === todayIso
    );
    const producedQty = todayProdEntries.reduce((s, e) => s + e.quantity, 0);
    const producedLhd = todayProdEntries
      .filter((e) => e.denomination.toUpperCase().includes('LHD'))
      .reduce((s, e) => s + e.quantity, 0);
    const producedRhd = todayProdEntries
      .filter((e) => e.denomination.toUpperCase().includes('RHD'))
      .reduce((s, e) => s + e.quantity, 0);

    const todayReceipts = materialReceipts.filter(
      (r) => r.createdAt.slice(0, 10) === todayIso
    );
    const receivedQty = todayReceipts.reduce((s, r) => s + r.quantity, 0);

    return {
      transferredQty,
      transferCount: todayTransfers.length,
      producedQty,
      producedLhd,
      producedRhd,
      receivedQty,
      receiptCount: todayReceipts.length,
    };
  }, [materialTransfers, recentEntries, materialReceipts, todayIso]);

  // 3. Stage Comparison Chart Data (Grouped S1 vs S2 across the 4 Bezel Groups + Plastic Parts)
  const stageGroups = useMemo(() => {
    const configs = [
      { key: 'LHD-DRIVER', label: 'LHD Driver', drive: 'LHD', side: 'DRIVER' },
      { key: 'LHD-PASS', label: 'LHD Pass.', drive: 'LHD', side: 'PASSENGER' },
      { key: 'RHD-DRIVER', label: 'RHD Driver', drive: 'RHD', side: 'DRIVER' },
      { key: 'RHD-PASS', label: 'RHD Pass.', drive: 'RHD', side: 'PASSENGER' },
    ] as const;

    return configs.map((cfg) => {
      const pvcs = pvcStock.filter(
        (p) => p.driveConfig === cfg.drive && p.side === cfg.side
      );
      const parts = plasticPartsStock.filter(
        (pp) => pp.driveConfig === cfg.drive && pp.side === cfg.side
      );
      const s1 =
        pvcs.reduce((s, p) => s + getS1Qty(p), 0) +
        parts.reduce((s, pp) => s + getS1Qty(pp), 0);
      const s2 =
        pvcs.reduce((s, p) => s + getS2Qty(p), 0) +
        parts.reduce((s, pp) => s + getS2Qty(pp), 0);
      return {
        key: cfg.key,
        label: cfg.label,
        s1,
        s2,
      };
    });
  }, [pvcStock, plasticPartsStock]);

  // 4. 7-Day Activity Series (Real daily aggregates)
  const sevenDaySeries = useMemo(() => {
    const days: string[] = [];
    const base = new Date(`${todayIso}T00:00:00Z`);
    for (let offset = 6; offset >= 0; offset--) {
      const d = new Date(base);
      d.setUTCDate(base.getUTCDate() - offset);
      days.push(d.toISOString().slice(0, 10));
    }

    const transferMap = new Map<string, number>();
    for (const tr of materialTransfers) {
      const day = tr.createdAt.slice(0, 10);
      transferMap.set(day, (transferMap.get(day) ?? 0) + tr.quantity);
    }

    const producedMap = new Map<string, number>();
    for (const entry of recentEntries) {
      if (entry.movementType === 'PRODUCTION_IN' && entry.quantity > 0) {
        const day = entry.createdAt.slice(0, 10);
        producedMap.set(day, (producedMap.get(day) ?? 0) + entry.quantity);
      }
    }

    return days.map((day) => ({
      day,
      label: formatAxisDay(day),
      transferred: transferMap.get(day) ?? 0,
      produced: producedMap.get(day) ?? 0,
    }));
  }, [todayIso, materialTransfers, recentEntries]);

  // 5. Low-Stock Watchlist
  const lowStockItems = useMemo<LowStockWatchItem[]>(() => {
    const alerts: LowStockWatchItem[] = [];

    const classify = (
      s1: number,
      s2: number
    ): {
      severity: 1 | 2 | 3 | 4;
      targetStage: 'S1' | 'S2';
      tag: string;
    } | null => {
      if (s1 === 0 && s2 === 0) {
        return { severity: 1, targetStage: 'S1', tag: 'Empty' };
      }
      if (s2 === 0 && s1 > 0) {
        return { severity: 2, targetStage: 'S2', tag: 'No S2' };
      }
      if (s2 < S2_LOW_THRESHOLD) {
        return { severity: 3, targetStage: 'S2', tag: 'Low S2' };
      }
      if (s1 < S1_LOW_THRESHOLD) {
        return { severity: 4, targetStage: 'S1', tag: 'Low S1' };
      }
      return null;
    };

    for (const pvc of pvcStock) {
      const s1 = getS1Qty(pvc);
      const s2 = getS2Qty(pvc);
      const cls = classify(s1, s2);
      if (cls) {
        alerts.push({
          key: `pvc-${pvc.id}`,
          category: 'PVC',
          productId: pvc.id,
          reference: pvc.reference,
          shortName: `${pvc.denomination.replace(/^BEZEL\s+/i, '')} · ${pvc.color}`,
          s1,
          s2,
          ...cls,
        });
      }
    }

    for (const part of plasticPartsStock) {
      const s1 = getS1Qty(part);
      const s2 = getS2Qty(part);
      const cls = classify(s1, s2);
      if (cls) {
        alerts.push({
          key: `pp-${part.id}`,
          category: 'PLASTIC_PART',
          plasticPartId: part.id,
          reference: part.code,
          shortName: `${part.driveConfig} · ${part.side}`,
          s1,
          s2,
          ...cls,
        });
      }
    }

    return alerts.sort(
      (a, b) => a.severity - b.severity || a.s2 - b.s2 || a.s1 - b.s1
    );
  }, [pvcStock, plasticPartsStock]);

  const visibleLowStock = useMemo(() => {
    if (lowStockScope === 'S2') {
      return lowStockItems.filter((item) => item.s2 < S2_LOW_THRESHOLD);
    }
    if (lowStockScope === 'S1') {
      return lowStockItems.filter((item) => item.s1 < S1_LOW_THRESHOLD);
    }
    return lowStockItems;
  }, [lowStockItems, lowStockScope]);

  // 6. S3 Sorted Stock Preview (highest or active products first, crisp with image thumbnails)
  const sortedFinished = useMemo(
    () =>
      [...products].sort(
        (a, b) => b.stockBalance - a.stockBalance || a.id - b.id
      ),
    [products]
  );

  // 7. Recent Operations Stream (Manager)
  const displayedMovements = useMemo(
    () =>
      recentMovements
        .filter(
          (m) =>
            m.movementType !== 'PVC_CONSUMPTION' &&
            m.movementType !== 'PLASTIC_PART_CONSUMPTION' &&
            m.movementType !== 'FINISHED_PRODUCT_CREATION'
        )
        .slice(0, 8),
    [recentMovements]
  );

  const handleOpenMovementRow = (m: StockMovementHistoryRecord) => {
    if (!onOpenTraceability) return;
    const isProd =
      m.movementType === 'PRODUCTION_IN' || m.transactionType === 'PRODUCTION';
    if (isProd) {
      onOpenTraceability({
        tab: 'pieces',
        searchQuery: m.serialNumber || m.referenceCode,
        dateMode: m.createdAt.slice(0, 10) === todayIso ? 'TODAY' : 'ALL',
        seq: Date.now(),
      });
      return;
    }

    let actionFilter: 'ALL' | StockTransactionType = 'ALL';
    if (m.transactionType === 'RECEIPT') actionFilter = 'RECEIPT';
    else if (m.transactionType === 'TRANSFER') actionFilter = 'TRANSFER';
    else if (m.transactionType === 'ADJUSTMENT') actionFilter = 'ADJUSTMENT';

    onOpenTraceability({
      tab: 'history',
      searchQuery: m.referenceCode,
      actionFilter,
      seq: Date.now(),
    });
  };

  // Chart SVG calculations
  const stageChartMax = useMemo(() => {
    const vals = stageGroups.flatMap((g) => [g.s1, g.s2]);
    return Math.max(10, ...vals);
  }, [stageGroups]);

  const trendSvg = useMemo(() => {
    const w = 640;
    const h = 190;
    const padX = 36;
    const padY = 20;
    const plotW = w - padX * 2;
    const plotH = h - padY * 2;
    const maxVal = Math.max(
      10,
      ...sevenDaySeries.flatMap((d) => [d.transferred, d.produced])
    );

    const xFor = (i: number) =>
      padX + (i / Math.max(1, sevenDaySeries.length - 1)) * plotW;
    const yFor = (val: number) => padY + plotH - (val / maxVal) * plotH;

    const transferPts = sevenDaySeries.map((d, i) => ({
      x: xFor(i),
      y: yFor(d.transferred),
    }));
    const producedPts = sevenDaySeries.map((d, i) => ({
      x: xFor(i),
      y: yFor(d.produced),
    }));

    const transferLine = buildSmoothPath(transferPts);
    const transferArea = `${transferLine} L ${
      transferPts[transferPts.length - 1]?.x ?? padX
    } ${padY + plotH} L ${transferPts[0]?.x ?? padX} ${padY + plotH} Z`;

    const producedLine = buildSmoothPath(producedPts);
    const producedArea = `${producedLine} L ${
      producedPts[producedPts.length - 1]?.x ?? padX
    } ${padY + plotH} L ${producedPts[0]?.x ?? padX} ${padY + plotH} Z`;

    return {
      w,
      h,
      padX,
      padY,
      plotH,
      maxVal,
      transferPts,
      producedPts,
      transferLine,
      transferArea,
      producedLine,
      producedArea,
    };
  }, [sevenDaySeries]);

  return (
    <div className="space-y-5">
      {/* Compact Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-500">
          <span className="font-bold text-[#1E162B]">{todayIso}</span>
          <span>·</span>
          <span>S1 → S2 → S3</span>
        </div>

        <div className="flex items-center gap-2">
          {isManager && onOpenReceive && (
            <button
              type="button"
              onClick={onOpenReceive}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[#1E162B] bg-white hover:bg-[#7F58AF]/10 border border-[#7F58AF]/20 rounded-xl transition-colors cursor-pointer whitespace-nowrap"
            >
              <PackagePlus className="w-3.5 h-3.5 text-[#7F58AF]" />
              <span>Receive</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenProduce}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-white bg-[#7F58AF] hover:bg-[#6B469B] rounded-xl transition-colors cursor-pointer whitespace-nowrap"
          >
            <CheckCircle2 className="w-3.5 h-3.5 text-[#FEB326]" />
            <span>Produce</span>
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            aria-label="Refresh dashboard"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#1E162B] bg-white hover:bg-[#7F58AF]/10 border border-[#7F58AF]/20 rounded-xl transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50"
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
            <AlertTriangle className="w-4 h-4 text-[#E84D8A] shrink-0" />
            <span className="font-semibold">{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            className="px-3 py-1 rounded-lg bg-[#E84D8A] text-white font-bold cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* ROW 1: 4 Visual KPI Cards (Dark Hero S1 Card + 3 Crisp Ring-Stat Cards) */}
      <section
        aria-label="Three stock locations S1, S2, S3"
        className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
      >
        {/* KPI 1: S1 Warehouse (Hero Dark Card) */}
        <button
          type="button"
          onClick={() => onOpenStockStage('S1')}
          className="bg-[#1E162B] hover:bg-[#261C36] text-white rounded-2xl p-4.5 text-left transition-colors cursor-pointer flex items-center justify-between gap-3 border border-[#7F58AF]/30 shadow-xs"
        >
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#64C5EB]">
              <Warehouse className="w-3.5 h-3.5 shrink-0" />
              <span>S1 Warehouse</span>
            </div>
            <p className="text-2xl font-extrabold font-mono tabular-nums text-white">
              {stageStats.s1Total.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-300">PCS</span>
            </p>
            <p className="text-[11px] font-mono tabular-nums text-slate-300">
              PVC {stageStats.s1Pvc} · Plastic {stageStats.s1Plastic}
            </p>
          </div>
          <MiniRing
            percent={Math.round((stageStats.s1StockedCount / 16) * 100)}
            strokeColor="#FEB326"
            trackColor="#382B4D"
            textColor="#FFFFFF"
            label={`${stageStats.s1StockedCount}/16`}
          />
        </button>

        {/* KPI 2: S2 Production Line */}
        <button
          type="button"
          onClick={() => onOpenStockStage('S2')}
          className="bg-white hover:bg-[#FAF9F6] rounded-2xl p-4.5 text-left transition-colors cursor-pointer flex items-center justify-between gap-3 border border-[#7F58AF]/20 shadow-xs"
        >
          <div className="min-w-0 space-y-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#7F58AF] block">
              S2 Production Line
            </span>
            <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B]">
              {stageStats.s2Total.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-500">PCS</span>
            </p>
            <p className="text-[11px] font-mono tabular-nums text-slate-500">
              PVC {stageStats.s2Pvc} · Plastic {stageStats.s2Plastic}
            </p>
          </div>
          <MiniRing
            percent={stageStats.readinessPct}
            strokeColor="#7F58AF"
            label={`${stageStats.buildableRefCount}/12`}
          />
        </button>

        {/* KPI 3: S3 Finished Goods */}
        <button
          type="button"
          onClick={() => onOpenStockStage('S3')}
          className="bg-white hover:bg-[#FAF9F6] rounded-2xl p-4.5 text-left transition-colors cursor-pointer flex items-center justify-between gap-3 border border-[#7F58AF]/20 shadow-xs"
        >
          <div className="min-w-0 space-y-1.5">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#1E162B] block">
              S3 Finished Goods
            </span>
            <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B]">
              {stageStats.s3Total.toLocaleString()}{' '}
              <span className="text-xs font-normal text-slate-500">PCS</span>
            </p>
            <p className="text-[11px] font-mono tabular-nums text-slate-500">
              LHD {stageStats.s3Lhd} · RHD {stageStats.s3Rhd}
            </p>
          </div>
          <MiniRing
            percent={
              products.length > 0
                ? Math.round((stageStats.s3StockedCount / products.length) * 100)
                : 0
            }
            strokeColor="#64C5EB"
            label={`${stageStats.s3StockedCount}/12`}
          />
        </button>

        {/* KPI 4: Today Output (Manager) or Moved Today (Operator) */}
        {isManager ? (
          <button
            type="button"
            onClick={() =>
              onOpenTraceability?.({
                tab: 'pieces',
                dateMode: 'TODAY',
                seq: Date.now(),
              })
            }
            className="bg-white hover:bg-[#FAF9F6] rounded-2xl p-4.5 text-left transition-colors cursor-pointer flex items-center justify-between gap-3 border border-[#7F58AF]/20 shadow-xs"
          >
            <div className="min-w-0 space-y-1.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#E84D8A] block">
                Produced Today
              </span>
              <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B]">
                {todayStats.producedQty.toLocaleString()}{' '}
                <span className="text-xs font-normal text-slate-500">PCS</span>
              </p>
              <p className="text-[11px] font-mono tabular-nums text-slate-500">
                LHD {todayStats.producedLhd} · RHD {todayStats.producedRhd}
              </p>
            </div>
            <MiniRing
              percent={
                todayStats.producedQty > 0
                  ? Math.min(100, Math.max(15, todayStats.producedQty * 5))
                  : 0
              }
              strokeColor="#E84D8A"
              label={`S2→S3`}
            />
          </button>
        ) : (
          <button
            type="button"
            onClick={() =>
              onOpenTransfer({ category: 'PVC', productId: pvcStock[0]?.id })
            }
            className="bg-white hover:bg-[#FAF9F6] rounded-2xl p-4.5 text-left transition-colors cursor-pointer flex items-center justify-between gap-3 border border-[#7F58AF]/20 shadow-xs"
          >
            <div className="min-w-0 space-y-1.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#7F58AF] block">
                Moved S1 → S2 Today
              </span>
              <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B]">
                {todayStats.transferredQty.toLocaleString()}{' '}
                <span className="text-xs font-normal text-slate-500">PCS</span>
              </p>
              <p className="text-[11px] font-mono tabular-nums text-slate-500">
                {todayStats.transferCount} transfers
              </p>
            </div>
            <MiniRing
              percent={stageStats.readinessPct}
              strokeColor="#16A34A"
              label={`${stageStats.readinessPct}%`}
            />
          </button>
        )}
      </section>

      {/* ROW 2: Interactive Analytics Chart (8 cols) + Readiness & S3 Showcase (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Chart Panel */}
        <section
          aria-label="Stock balance and 7-day flow statistics"
          className="lg:col-span-8 bg-white border border-[#7F58AF]/20 rounded-2xl p-5 flex flex-col justify-between gap-4 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-5">
              <div>
                <span className="text-[11px] font-semibold text-slate-500 uppercase block">
                  S1 → S2 Today
                </span>
                <span className="text-lg font-extrabold font-mono tabular-nums text-[#7F58AF]">
                  {todayStats.transferredQty} PCS
                </span>
              </div>
              {isManager && (
                <>
                  <div>
                    <span className="text-[11px] font-semibold text-slate-500 uppercase block">
                      Received S1 Today
                    </span>
                    <span className="text-lg font-extrabold font-mono tabular-nums text-[#1E162B]">
                      +{todayStats.receivedQty} PCS
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] font-semibold text-slate-500 uppercase block">
                      Produced Today
                    </span>
                    <span className="text-lg font-extrabold font-mono tabular-nums text-[#E84D8A]">
                      {todayStats.producedQty} PCS
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/15 rounded-xl text-xs font-bold">
              <button
                type="button"
                onClick={() => setChartMode('stages')}
                className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                  chartMode === 'stages'
                    ? 'bg-[#1E162B] text-white'
                    : 'text-slate-600 hover:text-[#1E162B]'
                }`}
              >
                S1 vs S2 Stock
              </button>
              <button
                type="button"
                onClick={() => setChartMode('trend')}
                className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                  chartMode === 'trend'
                    ? 'bg-[#1E162B] text-white'
                    : 'text-slate-600 hover:text-[#1E162B]'
                }`}
              >
                7-Day Flow
              </button>
            </div>
          </div>

          {chartMode === 'stages' ? (
            /* Grouped Vertical Bar Chart: S1 vs S2 across LHD/RHD Driver/Passenger */
            <div className="space-y-3">
              <div className="grid grid-cols-4 gap-4 items-end h-48 pt-4 px-2 border-b border-[#7F58AF]/15">
                {stageGroups.map((grp) => {
                  const s1Pct = Math.max(
                    4,
                    Math.round((grp.s1 / stageChartMax) * 100)
                  );
                  const s2Pct = Math.max(
                    4,
                    Math.round((grp.s2 / stageChartMax) * 100)
                  );
                  return (
                    <button
                      key={grp.key}
                      type="button"
                      onClick={() => onOpenStockStage('S1')}
                      className="h-full flex flex-col justify-end items-center gap-2 group cursor-pointer focus:outline-none"
                    >
                      <div className="w-full flex-1 flex items-end justify-center gap-2.5 px-2">
                        <div className="flex flex-col items-center justify-end h-full flex-1 max-w-[34px]">
                          <span className="text-[10px] font-mono tabular-nums font-bold text-[#1E162B] mb-1">
                            {grp.s1}
                          </span>
                          <div
                            className="w-full rounded-t-lg bg-[#1E162B] group-hover:bg-[#312445] transition-all"
                            style={{ height: `${grp.s1 > 0 ? s1Pct : 3}%` }}
                          />
                        </div>
                        <div className="flex flex-col items-center justify-end h-full flex-1 max-w-[34px]">
                          <span className="text-[10px] font-mono tabular-nums font-bold text-[#FEB326] mb-1">
                            {grp.s2}
                          </span>
                          <div
                            className="w-full rounded-t-lg bg-[#FEB326] group-hover:opacity-90 transition-all"
                            style={{ height: `${grp.s2 > 0 ? s2Pct : 3}%` }}
                          />
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-4 gap-4 px-2 text-center">
                {stageGroups.map((grp) => (
                  <span
                    key={grp.key}
                    className="text-xs font-bold text-slate-700"
                  >
                    {grp.label}
                  </span>
                ))}
              </div>

              <div className="flex items-center justify-end gap-5 text-[11px] font-semibold text-slate-600 pt-1">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#1E162B]" />
                  S1 Warehouse
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-xs bg-[#FEB326]" />
                  S2 Line
                </span>
              </div>
            </div>
          ) : (
            /* Smooth Area / Line Chart for 7-Day Real Activity */
            <div className="space-y-2">
              <div className="relative w-full">
                <svg
                  viewBox={`0 0 ${trendSvg.w} ${trendSvg.h}`}
                  className="w-full h-48 overflow-visible"
                  role="img"
                  aria-label="7-day factory flow chart"
                >
                  <defs>
                    <linearGradient id="pomosFlowGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#7F58AF" stopOpacity="0.28" />
                      <stop offset="100%" stopColor="#7F58AF" stopOpacity="0.02" />
                    </linearGradient>
                    <linearGradient id="pomosProdGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#FEB326" stopOpacity="0.28" />
                      <stop offset="100%" stopColor="#FEB326" stopOpacity="0.02" />
                    </linearGradient>
                  </defs>

                  {[0, 0.5, 1].map((frac) => {
                    const y = trendSvg.padY + trendSvg.plotH * (1 - frac);
                    const val = Math.round(trendSvg.maxVal * frac);
                    return (
                      <g key={frac}>
                        <line
                          x1={trendSvg.padX}
                          y1={y}
                          x2={trendSvg.w - trendSvg.padX}
                          y2={y}
                          stroke="#EAE5F5"
                          strokeWidth="1"
                        />
                        <text
                          x={trendSvg.padX - 6}
                          y={y + 3}
                          textAnchor="end"
                          className="fill-slate-400 text-[10px] font-mono"
                        >
                          {val}
                        </text>
                      </g>
                    );
                  })}

                  <path d={trendSvg.transferArea} fill="url(#pomosFlowGrad)" />
                  <path
                    d={trendSvg.transferLine}
                    fill="none"
                    stroke="#7F58AF"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                  />

                  {isManager && (
                    <>
                      <path
                        d={trendSvg.producedArea}
                        fill="url(#pomosProdGrad)"
                      />
                      <path
                        d={trendSvg.producedLine}
                        fill="none"
                        stroke="#E84D8A"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                      />
                    </>
                  )}

                  {sevenDaySeries.map((pt, i) => {
                    const tp = trendSvg.transferPts[i];
                    const pp = trendSvg.producedPts[i];
                    const active = hoveredChartIdx === i;
                    return (
                      <g
                        key={pt.day}
                        onMouseEnter={() => setHoveredChartIdx(i)}
                        onMouseLeave={() => setHoveredChartIdx(null)}
                        className="cursor-pointer"
                      >
                        <rect
                          x={tp.x - 24}
                          y={trendSvg.padY}
                          width={48}
                          height={trendSvg.plotH}
                          fill="transparent"
                        />
                        <circle
                          cx={tp.x}
                          cy={tp.y}
                          r={active ? 5 : 3.5}
                          fill="#7F58AF"
                          stroke="#FFFFFF"
                          strokeWidth="1.5"
                        />
                        {isManager && (
                          <circle
                            cx={pp.x}
                            cy={pp.y}
                            r={active ? 5 : 3.5}
                            fill="#E84D8A"
                            stroke="#FFFFFF"
                            strokeWidth="1.5"
                          />
                        )}
                        <text
                          x={tp.x}
                          y={trendSvg.h - 2}
                          textAnchor="middle"
                          className="fill-slate-500 text-[10px] font-mono"
                        >
                          {pt.label}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-600 pt-1">
                <span>
                  {hoveredChartIdx !== null
                    ? `${sevenDaySeries[hoveredChartIdx].label}: S1→S2 ${
                        sevenDaySeries[hoveredChartIdx].transferred
                      } PCS${
                        isManager
                          ? ` · Produced ${sevenDaySeries[hoveredChartIdx].produced} PCS`
                          : ''
                      }`
                    : 'Hover a point for daily volume'}
                </span>
                <div className="flex items-center gap-4 font-sans font-semibold">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#7F58AF]" />
                    S1 → S2
                  </span>
                  {isManager && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-full bg-[#E84D8A]" />
                      Produced
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Right Panel: S2 Line Readiness Donut + S3 Finished Showcase */}
        <section
          aria-label="Line readiness and S3 finished stock"
          className="lg:col-span-4 bg-white border border-[#7F58AF]/20 rounded-2xl p-5 flex flex-col justify-between gap-4 shadow-xs"
        >
          <div className="flex items-center justify-between gap-4 pb-4 border-b border-[#7F58AF]/15">
            <div className="relative w-24 h-24 shrink-0 flex items-center justify-center">
              <svg
                className="w-24 h-24 -rotate-90"
                viewBox="0 0 88 88"
                aria-hidden="true"
              >
                <circle
                  cx="44"
                  cy="44"
                  r="36"
                  fill="none"
                  stroke="#F0ECF8"
                  strokeWidth="9"
                />
                <circle
                  cx="44"
                  cy="44"
                  r="36"
                  fill="none"
                  stroke="#7F58AF"
                  strokeWidth="9"
                  strokeLinecap="round"
                  strokeDasharray={2 * Math.PI * 36}
                  strokeDashoffset={
                    2 * Math.PI * 36 * (1 - stageStats.readinessPct / 100)
                  }
                />
              </svg>
              <div className="absolute text-center">
                <span className="text-lg font-extrabold font-mono tabular-nums text-[#1E162B] block leading-none">
                  {stageStats.readinessPct}%
                </span>
                <span className="text-[10px] font-mono text-slate-500">
                  S2 Ready
                </span>
              </div>
            </div>

            <div className="flex-1 min-w-0 space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Assemblies</span>
                <span className="font-mono tabular-nums font-bold text-[#1E162B]">
                  {stageStats.buildableRefCount} / 12
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">S2 PVC</span>
                <span className="font-mono tabular-nums font-bold text-[#1E162B]">
                  {stageStats.s2Pvc} PCS
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">S2 Plastic</span>
                <span className="font-mono tabular-nums font-bold text-[#1E162B]">
                  {stageStats.s2Plastic} PCS
                </span>
              </div>
            </div>
          </div>

          <div className="space-y-2.5 flex-1">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-bold uppercase tracking-wider text-[#1E162B]">
                S3 Finished Stock
              </h2>
              <button
                type="button"
                onClick={() => onOpenStockStage('S3')}
                className="text-[11px] font-bold text-[#7F58AF] hover:underline cursor-pointer"
              >
                All 12 →
              </button>
            </div>

            <div className="space-y-1.5 max-h-[175px] overflow-y-auto pr-0.5">
              {sortedFinished.slice(0, 5).map((prod) => (
                <button
                  key={prod.id}
                  type="button"
                  onClick={() => onOpenStockStage('S3', prod.reference)}
                  className="w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl bg-[#FAF9F6] hover:bg-[#7F58AF]/10 transition-colors cursor-pointer text-left"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-white border border-[#7F58AF]/15 flex items-center justify-center shrink-0 overflow-hidden">
                      {prod.imageUrl ? (
                        <img
                          src={prod.imageUrl}
                          alt={prod.reference}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-contain"
                        />
                      ) : (
                        <Package className="w-4 h-4 text-[#7F58AF]" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-xs font-mono font-bold text-[#1E162B] truncate">
                        {prod.reference}
                      </p>
                      <p className="text-[10px] text-slate-500 truncate">
                        {prod.denomination.replace(/^BEZEL\s+/i, '')} ·{' '}
                        {prod.color}
                      </p>
                    </div>
                  </div>
                  <span className="font-mono tabular-nums text-xs font-extrabold text-[#1E162B] shrink-0">
                    {prod.stockBalance}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* ROW 3: Low-Stock Watchlist | S1 -> S2 Moves | Recent Operations */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Panel 1: Low-Stock Watchlist */}
        <section
          aria-label="Low-stock references watchlist"
          className="lg:col-span-4 bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3 shadow-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-[#1E162B]">
              Low Stock ({visibleLowStock.length})
            </h2>

            <div className="flex items-center gap-0.5 p-0.5 bg-[#FAF9F6] border border-[#7F58AF]/15 rounded-lg text-[11px] font-bold">
              {(
                [
                  { id: 'ALL', label: 'All' },
                  { id: 'S2', label: 'S2' },
                  { id: 'S1', label: 'S1' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setLowStockScope(tab.id)}
                  className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                    lowStockScope === tab.id
                      ? 'bg-[#1E162B] text-white'
                      : 'text-slate-600 hover:text-[#1E162B]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {visibleLowStock.length === 0 ? (
            <div className="py-8 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl">
              All references stocked
            </div>
          ) : (
            <div className="overflow-x-auto border border-[#7F58AF]/15 rounded-xl max-h-[280px] overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-[#FAF9F6] border-b border-[#7F58AF]/15 text-[11px] font-semibold text-[#7F58AF]">
                  <tr>
                    <th className="py-2 px-3">Ref</th>
                    <th className="py-2 px-2 text-right">S1</th>
                    <th className="py-2 px-2 text-right">S2</th>
                    <th className="py-2 px-3 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                  {visibleLowStock.map((item) => (
                    <tr
                      key={item.key}
                      onClick={() =>
                        onOpenStockStage(item.targetStage, item.reference)
                      }
                      className="hover:bg-[#FAF9F6] cursor-pointer"
                    >
                      <td className="py-2 px-3">
                        <span className="font-mono font-bold text-[#1E162B] block whitespace-nowrap">
                          {item.reference}
                        </span>
                        <span className="text-[10px] text-slate-500 block truncate max-w-[130px]">
                          {item.shortName}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums font-semibold text-[#1E162B]">
                        {item.s1}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-mono tabular-nums font-bold ${
                          item.s2 === 0
                            ? 'text-[#DC2626]'
                            : item.s2 < S2_LOW_THRESHOLD
                            ? 'text-[#D97706]'
                            : 'text-[#1E162B]'
                        }`}
                      >
                        {item.s2}
                      </td>
                      <td
                        className="py-2 px-3 text-right whitespace-nowrap"
                        onClick={(e) => {
                          if (item.s1 > 0 && item.s2 < S2_LOW_THRESHOLD) {
                            e.stopPropagation();
                            onOpenTransfer({
                              category: item.category,
                              productId: item.productId ?? null,
                              plasticPartId: item.plasticPartId ?? null,
                            });
                          }
                        }}
                      >
                        {item.s1 > 0 && item.s2 < S2_LOW_THRESHOLD ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#7F58AF]/10 hover:bg-[#7F58AF] text-[#7F58AF] hover:text-white text-[11px] font-bold transition-colors cursor-pointer"
                          >
                            <span>Move</span>
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        ) : (
                          <span
                            className={`text-[11px] font-bold ${
                              item.severity === 1
                                ? 'text-[#DC2626]'
                                : item.severity <= 3
                                ? 'text-[#D97706]'
                                : 'text-slate-500'
                            }`}
                          >
                            {item.tag}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Panel 2: S1 -> S2 Material Transfers */}
        <section
          aria-label="Material movement between S1 warehouse and S2 production line"
          className="lg:col-span-4 bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3 shadow-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-[#1E162B]">
              S1 → S2 Transfers
            </h2>
            <button
              type="button"
              onClick={() =>
                onOpenTransfer({
                  category: 'PVC',
                  productId: pvcStock[0]?.id,
                })
              }
              className="text-xs font-bold text-[#7F58AF] hover:underline cursor-pointer"
            >
              Transfer →
            </button>
          </div>

          {materialTransfers.length === 0 ? (
            <div className="py-8 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl">
              No transfers yet
            </div>
          ) : (
            <div className="overflow-x-auto border border-[#7F58AF]/15 rounded-xl max-h-[280px] overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-[#FAF9F6] border-b border-[#7F58AF]/15 text-[11px] font-semibold text-[#7F58AF]">
                  <tr>
                    <th className="py-2 px-3">Material</th>
                    <th className="py-2 px-2 text-right">Qty</th>
                    <th className="py-2 px-3 text-right">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                  {materialTransfers.slice(0, 8).map((tr) => (
                    <tr
                      key={tr.id}
                      onClick={() =>
                        onOpenTransfer({
                          category: tr.materialCategory,
                          productId: tr.productId,
                          plasticPartId: tr.plasticPartId,
                        })
                      }
                      className="hover:bg-[#FAF9F6] cursor-pointer"
                    >
                      <td className="py-2 px-3">
                        <span className="font-mono font-bold text-[#1E162B] block whitespace-nowrap">
                          {tr.referenceCode}
                        </span>
                        <span className="text-[10px] text-slate-500 block truncate max-w-[130px]">
                          {tr.createdBy}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums font-bold text-[#7F58AF] whitespace-nowrap">
                        {tr.quantity} PCS
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-[11px] text-slate-500 whitespace-nowrap">
                        {formatShortUtc(tr.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Panel 3: Recent Operations (Manager) or S3 Reference List (Operator) */}
        {isManager ? (
          <section
            aria-label="Recent factory operations"
            className="lg:col-span-4 bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3 shadow-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[#1E162B]">
                Recent Operations
              </h2>
              <button
                type="button"
                onClick={() =>
                  onOpenTraceability?.({
                    tab: 'history',
                    seq: Date.now(),
                  })
                }
                className="text-xs font-bold text-[#7F58AF] hover:underline cursor-pointer"
              >
                History →
              </button>
            </div>

            {displayedMovements.length === 0 ? (
              <div className="py-8 text-center text-xs font-semibold text-slate-500 bg-[#FAF9F6] rounded-xl">
                No operations recorded
              </div>
            ) : (
              <div className="overflow-x-auto border border-[#7F58AF]/15 rounded-xl max-h-[280px] overflow-y-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 bg-[#FAF9F6] border-b border-[#7F58AF]/15 text-[11px] font-semibold text-[#7F58AF]">
                    <tr>
                      <th className="py-2 px-3">Action</th>
                      <th className="py-2 px-2">Ref</th>
                      <th className="py-2 px-3 text-right">Qty</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                    {displayedMovements.map((mv) => {
                      const isTransfer =
                        mv.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ||
                        mv.transactionType === 'TRANSFER';
                      const qtyLabel = isTransfer
                        ? `${mv.quantity}`
                        : mv.quantity > 0
                        ? `+${mv.quantity}`
                        : `${mv.quantity}`;
                      const qtyColor = isTransfer
                        ? 'text-[#7F58AF]'
                        : mv.quantity > 0
                        ? 'text-[#16A34A]'
                        : 'text-[#DC2626]';
                      return (
                        <tr
                          key={mv.id}
                          onClick={() => handleOpenMovementRow(mv)}
                          className="hover:bg-[#FAF9F6] cursor-pointer"
                        >
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span className="font-semibold text-[#1E162B] block">
                              {getMovementShortLabel(mv)}
                            </span>
                            <span className="font-mono tabular-nums text-[10px] text-slate-500">
                              {formatShortUtc(mv.createdAt)}
                            </span>
                          </td>
                          <td className="py-2 px-2">
                            <span className="font-mono font-bold text-[#1E162B] block whitespace-nowrap">
                              {mv.referenceCode}
                            </span>
                            {mv.serialNumber && (
                              <span className="font-mono text-[10px] text-[#7F58AF] block truncate max-w-[115px]">
                                {mv.serialNumber}
                              </span>
                            )}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono tabular-nums font-bold whitespace-nowrap ${qtyColor}`}
                          >
                            {qtyLabel}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        ) : (
          <section
            aria-label="S3 finished goods overview"
            className="lg:col-span-4 bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3 shadow-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-[#1E162B]">
                S3 Finished Goods
              </h2>
              <button
                type="button"
                onClick={() => onOpenStockStage('S3')}
                className="text-xs font-bold text-[#7F58AF] hover:underline cursor-pointer"
              >
                All 12 →
              </button>
            </div>

            <div className="overflow-x-auto border border-[#7F58AF]/15 rounded-xl max-h-[280px] overflow-y-auto">
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-[#FAF9F6] border-b border-[#7F58AF]/15 text-[11px] font-semibold text-[#7F58AF]">
                  <tr>
                    <th className="py-2 px-3">Ref</th>
                    <th className="py-2 px-2">Model</th>
                    <th className="py-2 px-3 text-right">Qty</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                  {products.map((prod) => (
                    <tr
                      key={prod.id}
                      onClick={() => onOpenStockStage('S3', prod.reference)}
                      className="hover:bg-[#FAF9F6] cursor-pointer"
                    >
                      <td className="py-2 px-3 font-mono font-bold text-[#1E162B] whitespace-nowrap">
                        {prod.reference}
                      </td>
                      <td className="py-2 px-2 text-slate-600 truncate max-w-[120px]">
                        {prod.color}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums font-bold text-[#1E162B] whitespace-nowrap">
                        {prod.stockBalance} PCS
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </div>
  );
});
