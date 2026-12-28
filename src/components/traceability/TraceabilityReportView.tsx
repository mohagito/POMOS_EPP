import React, { useEffect, useMemo, useState } from 'react';
import {
  FileDown,
  Printer,
  RefreshCw,
  Search,
  Users,
  PackageCheck,
  Layers,
  Calendar,
  QrCode,
  ArrowRight,
  X,
} from 'lucide-react';
import {
  IncomingBatchTraceabilityResult,
  ProductionEntryRecord,
  ProductWithStock,
} from '../../types/index.ts';
import { AllActivityHistoryView } from '../stock/StockCatalogueViews.tsx';
import { notifyToastSuccess } from '../../lib/swal.ts';
import { useAuth } from '../../context/AuthContext.tsx';
import { identifyIncomingMaterialBatch } from '../../services/stockService.ts';
import { formatIsoDateDdMmYyyy } from '../../lib/incomingQrHelpers.ts';

import { TraceabilityDrilldownSeed } from '../dashboard/FactoryDashboardView.tsx';

interface TraceabilityReportViewProps {
  entries: ProductionEntryRecord[];
  products: ProductWithStock[];
  isLoading: boolean;
  initialSeed?: TraceabilityDrilldownSeed | null;
  onRefresh: () => void;
}

interface OperatorSummaryRow {
  operatorId: string;
  faceACount: number;
  faceBCount: number;
  totalPieces: number;
  references: Set<string>;
  firstSeen: string;
  lastSeen: string;
}

export const TraceabilityReportView: React.FC<TraceabilityReportViewProps> = ({
  entries,
  isLoading,
  initialSeed = null,
  onRefresh,
}) => {
  const { getToken } = useAuth();
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const [activeTab, setActiveTab] = useState<'pieces' | 'batches' | 'history'>(
    'pieces'
  );
  const [batchLookupInput, setBatchLookupInput] = useState<string>('');
  const [isLookingUpBatch, setIsLookingUpBatch] = useState<boolean>(false);
  const [batchLookupError, setBatchLookupError] = useState<string | null>(null);
  const [batchLookupResult, setBatchLookupResult] =
    useState<IncomingBatchTraceabilityResult | null>(null);
  const [dateFilterMode, setDateFilterMode] = useState<'TODAY' | 'ALL' | 'CUSTOM'>(
    'TODAY'
  );
  const [customDate, setCustomDate] = useState<string>(todayIso);
  const [driveFilter, setDriveFilter] = useState<'ALL' | 'LHD' | 'RHD'>('ALL');
  const [selectedOperator, setSelectedOperator] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');

  useEffect(() => {
    if (!initialSeed) return;
    setActiveTab(initialSeed.tab);
    if (initialSeed.tab === 'pieces') {
      if (initialSeed.dateMode) {
        setDateFilterMode(initialSeed.dateMode);
      }
      setDriveFilter('ALL');
      setSelectedOperator(null);
      setSearchQuery(initialSeed.searchQuery ?? '');
    }
  }, [initialSeed]);

  const historySeed = useMemo(
    () =>
      initialSeed && initialSeed.tab === 'history'
        ? {
            query: initialSeed.searchQuery,
            action: initialSeed.actionFilter,
            seq: initialSeed.seq,
          }
        : null,
    [initialSeed]
  );

  const handleLookupIncomingBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = batchLookupInput.trim();
    if (!clean) {
      setBatchLookupError('Scan or enter an incoming batch QR identifier.');
      return;
    }
    setIsLookingUpBatch(true);
    setBatchLookupError(null);
    try {
      const token = await getToken();
      const res = await identifyIncomingMaterialBatch(clean, token);
      setBatchLookupResult(res);
    } catch (err: any) {
      setBatchLookupResult(null);
      setBatchLookupError(
        err?.message || 'Incoming batch QR code was not found.'
      );
    } finally {
      setIsLookingUpBatch(false);
    }
  };

  // Only production piece entries (PRODUCTION_IN)
  const productionEntriesOnly = useMemo(
    () => entries.filter((e) => e.movementType === 'PRODUCTION_IN' && e.quantity > 0),
    [entries]
  );

  // Filter by selected date, drive, operator, and search query
  const filteredEntries = useMemo(() => {
    return productionEntriesOnly.filter((entry) => {
      const entryDate = entry.createdAt.slice(0, 10);
      if (dateFilterMode === 'TODAY' && entryDate !== todayIso) {
        return false;
      }
      if (dateFilterMode === 'CUSTOM' && customDate && entryDate !== customDate) {
        return false;
      }

      if (
        driveFilter !== 'ALL' &&
        !entry.denomination.toUpperCase().includes(driveFilter)
      ) {
        return false;
      }

      const faceA = (entry.operatorFaceA || '').toUpperCase();
      const faceB = (entry.operatorFaceB || '').toUpperCase();
      if (
        selectedOperator &&
        faceA !== selectedOperator &&
        faceB !== selectedOperator
      ) {
        return false;
      }

      const q = searchQuery.trim().toUpperCase();
      if (!q) return true;

      return (
        entry.reference.toUpperCase().includes(q) ||
        entry.denomination.toUpperCase().includes(q) ||
        entry.color.toUpperCase().includes(q) ||
        (entry.serialNumber && entry.serialNumber.toUpperCase().includes(q)) ||
        faceA.includes(q) ||
        faceB.includes(q) ||
        (entry.operatorId && entry.operatorId.toUpperCase().includes(q))
      );
    });
  }, [
    productionEntriesOnly,
    dateFilterMode,
    todayIso,
    customDate,
    driveFilter,
    selectedOperator,
    searchQuery,
  ]);

  // Compute Operator Traceability Summary
  const {
    operatorRows,
    uniqueFaceAOperators,
    uniqueFaceBOperators,
    totalUniqueOperators,
  } = useMemo(() => {
    const map = new Map<string, OperatorSummaryRow>();
    const faceASet = new Set<string>();
    const faceBSet = new Set<string>();

    for (const entry of filteredEntries) {
      const faceA = (entry.operatorFaceA || '').trim().toUpperCase();
      const faceB = (entry.operatorFaceB || '').trim().toUpperCase();
      const ts = entry.createdAt;

      if (faceA) {
        faceASet.add(faceA);
        const existingA = map.get(faceA) || {
          operatorId: faceA,
          faceACount: 0,
          faceBCount: 0,
          totalPieces: 0,
          references: new Set<string>(),
          firstSeen: ts,
          lastSeen: ts,
        };
        existingA.faceACount += entry.quantity;
        existingA.totalPieces += entry.quantity;
        existingA.references.add(entry.reference);
        if (ts < existingA.firstSeen) existingA.firstSeen = ts;
        if (ts > existingA.lastSeen) existingA.lastSeen = ts;
        map.set(faceA, existingA);
      }

      if (faceB) {
        faceBSet.add(faceB);
        const existingB = map.get(faceB) || {
          operatorId: faceB,
          faceACount: 0,
          faceBCount: 0,
          totalPieces: 0,
          references: new Set<string>(),
          firstSeen: ts,
          lastSeen: ts,
        };
        existingB.faceBCount += entry.quantity;
        if (faceB !== faceA) {
          existingB.totalPieces += entry.quantity;
        }
        existingB.references.add(entry.reference);
        if (ts < existingB.firstSeen) existingB.firstSeen = ts;
        if (ts > existingB.lastSeen) existingB.lastSeen = ts;
        map.set(faceB, existingB);
      }
    }

    const sorted = Array.from(map.values()).sort(
      (a, b) => b.totalPieces - a.totalPieces || a.operatorId.localeCompare(b.operatorId)
    );

    return {
      operatorRows: sorted,
      uniqueFaceAOperators: faceASet.size,
      uniqueFaceBOperators: faceBSet.size,
      totalUniqueOperators: map.size,
    };
  }, [filteredEntries]);

  // Compute Reference Production Summary
  const referenceSummaryRows = useMemo(() => {
    const map = new Map<
      string,
      {
        reference: string;
        denomination: string;
        color: string;
        imageUrl: string;
        totalQty: number;
        operatorsA: Set<string>;
        operatorsB: Set<string>;
        lastProducedAt: string;
      }
    >();

    for (const entry of filteredEntries) {
      const existing = map.get(entry.reference) || {
        reference: entry.reference,
        denomination: entry.denomination,
        color: entry.color,
        imageUrl: entry.imageUrl,
        totalQty: 0,
        operatorsA: new Set<string>(),
        operatorsB: new Set<string>(),
        lastProducedAt: entry.createdAt,
      };
      existing.totalQty += entry.quantity;
      if (entry.operatorFaceA) existing.operatorsA.add(entry.operatorFaceA);
      if (entry.operatorFaceB) existing.operatorsB.add(entry.operatorFaceB);
      if (entry.createdAt > existing.lastProducedAt) {
        existing.lastProducedAt = entry.createdAt;
      }
      map.set(entry.reference, existing);
    }

    return Array.from(map.values()).sort((a, b) => b.totalQty - a.totalQty);
  }, [filteredEntries]);

  const totalPiecesProduced = useMemo(
    () => filteredEntries.reduce((sum, e) => sum + e.quantity, 0),
    [filteredEntries]
  );

  const lhdPieces = useMemo(
    () =>
      filteredEntries
        .filter((e) => e.denomination.toUpperCase().includes('LHD'))
        .reduce((sum, e) => sum + e.quantity, 0),
    [filteredEntries]
  );

  const rhdPieces = useMemo(
    () =>
      filteredEntries
        .filter((e) => e.denomination.toUpperCase().includes('RHD'))
        .reduce((sum, e) => sum + e.quantity, 0),
    [filteredEntries]
  );

  const activeReportDateLabel =
    dateFilterMode === 'TODAY'
      ? todayIso
      : dateFilterMode === 'CUSTOM'
      ? customDate
      : 'ALL-DATES';

  // Export Daily Traceability Report PDF (loads jsPDF on demand)
  const handleDownloadDailyReportPdf = async () => {
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
    });

    // Header Banner
    doc.setFillColor(30, 22, 43);
    doc.rect(12, 12, 186, 20, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.text('E.P.P. NATUR · POMOS PRODUCTION & TRACEABILITY REPORT', 17, 21);

    doc.setFontSize(8.5);
    doc.setTextColor(254, 179, 38);
    doc.text(
      `REPORT PERIOD: ${activeReportDateLabel}   |   GENERATED: ${new Date()
        .toISOString()
        .replace('T', ' ')
        .slice(0, 19)}`,
      17,
      28
    );

    // KPI Summary Strip
    doc.setDrawColor(127, 88, 175);
    doc.setLineWidth(0.4);
    doc.roundedRect(12, 36, 186, 18, 2, 2);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(127, 88, 175);
    doc.text('TOTAL PRODUCED', 18, 42);
    doc.text('TOTAL OPERATORS', 66, 42);
    doc.text('LHD / RHD SPLIT', 114, 42);
    doc.text('REFERENCES PRODUCED', 156, 42);

    doc.setFont('courier', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(30, 22, 43);
    doc.text(`${totalPiecesProduced} PCS`, 18, 49.5);
    doc.text(
      `${totalUniqueOperators} (A:${uniqueFaceAOperators} / B:${uniqueFaceBOperators})`,
      66,
      49.5
    );
    doc.text(`LHD:${lhdPieces} / RHD:${rhdPieces}`, 114, 49.5);
    doc.text(`${referenceSummaryRows.length} REFS`, 156, 49.5);

    let y = 62;

    // Section 1: Operator Traceability Summary
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 22, 43);
    doc.text('1. OPERATOR TRACEABILITY SUMMARY (FACE A & FACE B)', 12, y);
    y += 4;

    doc.setFillColor(127, 88, 175);
    doc.rect(12, y, 186, 7, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(7.5);
    doc.text('OPERATOR ID', 15, y + 4.8);
    doc.text('FACE A PCS', 55, y + 4.8);
    doc.text('FACE B PCS', 85, y + 4.8);
    doc.text('TOTAL PCS', 115, y + 4.8);
    doc.text('REFERENCES WORKED', 142, y + 4.8);
    y += 7;

    if (operatorRows.length === 0) {
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(100, 116, 139);
      doc.text('No operator activity recorded for this period.', 15, y + 5);
      y += 9;
    } else {
      for (const op of operatorRows) {
        if (y > 270) {
          doc.addPage();
          y = 16;
        }
        doc.setDrawColor(226, 232, 240);
        doc.line(12, y + 6.5, 198, y + 6.5);
        doc.setFont('courier', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(30, 22, 43);
        doc.text(op.operatorId, 15, y + 4.5);
        doc.text(`${op.faceACount} PCS`, 55, y + 4.5);
        doc.text(`${op.faceBCount} PCS`, 85, y + 4.5);
        doc.text(`${op.totalPieces} PCS`, 115, y + 4.5);
        doc.setFont('courier', 'normal');
        doc.setFontSize(7);
        doc.text(
          Array.from(op.references).join(', ').slice(0, 34),
          142,
          y + 4.5
        );
        y += 6.5;
      }
    }

    y += 7;

    // Section 2: Production by Reference
    if (y > 250) {
      doc.addPage();
      y = 16;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 22, 43);
    doc.text('2. PRODUCTION BY REFERENCE', 12, y);
    y += 4;

    doc.setFillColor(127, 88, 175);
    doc.rect(12, y, 186, 7, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(7.5);
    doc.text('REFERENCE', 15, y + 4.8);
    doc.text('DENOMINATION & COLOR', 56, y + 4.8);
    doc.text('OPERATORS (A / B)', 132, y + 4.8);
    doc.text('QTY', 194, y + 4.8, { align: 'right' });
    y += 7;

    for (const refRow of referenceSummaryRows) {
      if (y > 270) {
        doc.addPage();
        y = 16;
      }
      doc.setDrawColor(226, 232, 240);
      doc.line(12, y + 6.5, 198, y + 6.5);
      doc.setFont('courier', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(30, 22, 43);
      doc.text(refRow.reference, 15, y + 4.5);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.text(
        `${refRow.denomination.replace(/^BEZEL\s+/i, '')} · ${refRow.color}`,
        56,
        y + 4.5
      );
      doc.setFont('courier', 'normal');
      doc.setFontSize(7);
      const opsText = `A:${Array.from(refRow.operatorsA).join(',')} B:${Array.from(
        refRow.operatorsB
      ).join(',')}`;
      doc.text(opsText.slice(0, 32), 132, y + 4.5);
      doc.setFont('courier', 'bold');
      doc.setFontSize(8.5);
      doc.text(`${refRow.totalQty} PCS`, 194, y + 4.5, { align: 'right' });
      y += 6.5;
    }

    y += 7;

    // Section 3: Piece-by-Piece Traceability Ledger
    if (y > 245) {
      doc.addPage();
      y = 16;
    }
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(30, 22, 43);
    doc.text('3. PIECE-BY-PIECE TRACEABILITY LOG', 12, y);
    y += 4;

    doc.setFillColor(30, 22, 43);
    doc.rect(12, y, 186, 7, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(7.5);
    doc.text('SERIAL', 15, y + 4.8);
    doc.text('REFERENCE', 42, y + 4.8);
    doc.text('PART / COLOR', 78, y + 4.8);
    doc.text('FACE A', 132, y + 4.8);
    doc.text('FACE B', 154, y + 4.8);
    doc.text('DATE & TIME', 195, y + 4.8, { align: 'right' });
    y += 7;

    for (const item of filteredEntries) {
      if (y > 275) {
        doc.addPage();
        y = 16;
      }
      doc.setDrawColor(226, 232, 240);
      doc.line(12, y + 6, 198, y + 6);
      doc.setFont('courier', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(30, 22, 43);
      doc.text(item.serialNumber || `#${item.movementId}`, 15, y + 4.2);
      doc.text(item.reference, 42, y + 4.2);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.text(
        `${item.denomination.replace(/^BEZEL\s+/i, '')} · ${item.color}`,
        78,
        y + 4.2
      );
      doc.setFont('courier', 'bold');
      doc.text(item.operatorFaceA || '-', 132, y + 4.2);
      doc.text(item.operatorFaceB || '-', 154, y + 4.2);
      doc.setFont('courier', 'normal');
      doc.setFontSize(6.5);
      doc.text(
        new Date(item.createdAt).toISOString().replace('T', ' ').slice(0, 19),
        195,
        y + 4.2,
        { align: 'right' }
      );
      y += 6;
    }

    doc.save(`POMOS-TRACEABILITY-REPORT-${activeReportDateLabel}.pdf`);
    notifyToastSuccess(
      'Traceability Report Exported',
      `POMOS-TRACEABILITY-REPORT-${activeReportDateLabel}.pdf downloaded`
    );
  };

  // Export CSV for Excel
  const handleExportCsv = () => {
    const headers = [
      'Movement ID',
      'Serial Number',
      'Reference',
      'Denomination',
      'Color',
      'Operator Face A',
      'Operator Face B',
      'Quantity',
      'Timestamp',
    ];
    const rows = filteredEntries.map((e) => [
      e.movementId,
      e.serialNumber || '',
      e.reference,
      e.denomination,
      e.color,
      e.operatorFaceA || '',
      e.operatorFaceB || '',
      e.quantity,
      new Date(e.createdAt).toISOString().replace('T', ' ').slice(0, 19),
    ]);

    const csvContent = [
      headers.join(','),
      ...rows.map((r) =>
        r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ),
    ].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute(
      'download',
      `POMOS-TRACEABILITY-${activeReportDateLabel}.csv`
    );
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      {/* Unified Manager Audit Tab Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="flex items-center gap-1 p-1 bg-white border border-[#7F58AF]/20 rounded-xl"
          role="tablist"
          aria-label="Traceability sections"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'pieces'}
            onClick={() => setActiveTab('pieces')}
            className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'pieces'
                ? 'bg-[#7F58AF] text-white'
                : 'text-slate-600 hover:text-[#7F58AF]'
            }`}
          >
            Produced Pieces &amp; QR
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'batches'}
            onClick={() => setActiveTab('batches')}
            className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'batches'
                ? 'bg-[#7F58AF] text-white'
                : 'text-slate-600 hover:text-[#7F58AF]'
            }`}
          >
            Incoming Batch QR Lookup
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'history'}
            onClick={() => setActiveTab('history')}
            className={`px-3.5 py-2 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'history'
                ? 'bg-[#7F58AF] text-white'
                : 'text-slate-600 hover:text-[#7F58AF]'
            }`}
          >
            Full S1–S3 History
          </button>
        </div>
      </div>

      {activeTab === 'history' ? (
        <AllActivityHistoryView initialFilterSeed={historySeed} />
      ) : activeTab === 'batches' ? (
        <div className="space-y-5">
          <form
            onSubmit={handleLookupIncomingBatch}
            className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 flex flex-wrap items-center gap-3"
          >
            <div className="flex-1 min-w-[240px] relative">
              <QrCode className="w-4 h-4 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={batchLookupInput}
                onChange={(e) => {
                  setBatchLookupInput(e.target.value);
                  setBatchLookupError(null);
                }}
                placeholder="Scan or enter Incoming Batch QR (e.g. INC-261117-0001-01-XXXX)..."
                className="w-full pl-9 pr-3 py-2.5 text-xs font-mono font-bold text-[#1E162B] bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
              />
            </div>

            <button
              type="submit"
              disabled={isLookingUpBatch}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-bold text-white bg-[#7F58AF] hover:bg-[#6B469B] rounded-xl transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <Search className="w-3.5 h-3.5" />
              <span>{isLookingUpBatch ? 'Looking up...' : 'Lookup Batch QR'}</span>
            </button>
          </form>

          {batchLookupError && (
            <div
              role="alert"
              className="p-4 rounded-2xl bg-[#E84D8A]/10 border border-[#E84D8A]/40 text-xs font-semibold text-[#1E162B]"
            >
              {batchLookupError}
            </div>
          )}

          {batchLookupResult && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                {/* Package Card */}
                <div className="bg-white border-2 border-[#7F58AF] rounded-2xl p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase text-[#7F58AF]">
                      Incoming Package Batch
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void import('../../lib/incomingQrPdf.ts').then(
                          ({ openAndDownloadIncomingQrPdf }) =>
                            openAndDownloadIncomingQrPdf([
                              batchLookupResult.batch,
                            ])
                        );
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#1E162B] text-white text-[11px] font-bold cursor-pointer"
                    >
                      <Printer className="w-3 h-3 text-[#FEB326]" />
                      <span>Print Label</span>
                    </button>
                  </div>
                  <p className="text-sm font-extrabold font-mono text-[#1E162B]">
                    {batchLookupResult.batch.batchCode}
                  </p>
                  <div className="text-xs space-y-1 text-slate-700">
                    <p>
                      <span className="text-slate-500">Material:</span>{' '}
                      <strong className="text-[#1E162B]">
                        {batchLookupResult.batch.referenceName}
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Reference:</span>{' '}
                      <strong className="font-mono text-[#1E162B]">
                        {batchLookupResult.batch.referenceCode}
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Package:</span>{' '}
                      <strong className="font-mono text-[#1E162B]">
                        {batchLookupResult.batch.packageIndex} of{' '}
                        {batchLookupResult.batch.totalPackages} (
                        {batchLookupResult.batch.packageQuantity} PCS)
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Incoming Date:</span>{' '}
                      <strong className="font-mono text-[#1E162B]">
                        {formatIsoDateDdMmYyyy(
                          batchLookupResult.batch.deliveryDate
                        )}
                      </strong>
                    </p>
                  </div>
                </div>

                {/* Receipt Card */}
                <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 space-y-2.5">
                  <span className="text-[11px] font-bold uppercase text-[#7F58AF] block">
                    Original Receipt (#{batchLookupResult.receipt.id})
                  </span>
                  <div className="text-xs space-y-1 text-slate-700">
                    <p>
                      <span className="text-slate-500">Total Delivered:</span>{' '}
                      <strong className="font-mono text-[#1E162B]">
                        +{batchLookupResult.receipt.quantity} PCS (
                        {batchLookupResult.receipt.packageCount} labels)
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Supplier:</span>{' '}
                      <strong className="text-[#1E162B]">
                        {batchLookupResult.receipt.supplier || '—'}
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Notes:</span>{' '}
                      <span>{batchLookupResult.receipt.notes || '—'}</span>
                    </p>
                    <p>
                      <span className="text-slate-500">Received By:</span>{' '}
                      <strong className="font-mono text-[#1E162B]">
                        {batchLookupResult.receipt.createdBy}
                      </strong>
                    </p>
                    <p>
                      <span className="text-slate-500">Registered At:</span>{' '}
                      <span className="font-mono">
                        {new Date(batchLookupResult.receipt.createdAt)
                          .toISOString()
                          .replace('T', ' ')
                          .slice(0, 16)}
                      </span>
                    </p>
                  </div>
                </div>

                {/* Current Stock Balance Card */}
                <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 space-y-2.5">
                  <span className="text-[11px] font-bold uppercase text-[#7F58AF] block">
                    Current Reference Stock (S1 / S2)
                  </span>
                  <div className="space-y-2 pt-1 text-xs font-mono">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">S1 Warehouse:</span>
                      <strong className="text-sm text-[#1E162B]">
                        {batchLookupResult.currentStock.warehouseBalance} PCS
                      </strong>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">S2 Line:</span>
                      <strong className="text-sm text-[#7F58AF]">
                        {batchLookupResult.currentStock.productionLineBalance}{' '}
                        PCS
                      </strong>
                    </div>
                    <div className="flex items-center justify-between pt-1.5 border-t border-[#7F58AF]/15">
                      <span className="text-slate-500">Total Material:</span>
                      <strong className="text-sm text-[#1E162B]">
                        {batchLookupResult.currentStock.totalMaterialBalance}{' '}
                        PCS
                      </strong>
                    </div>
                  </div>
                </div>
              </div>

              {/* Subsequent Transfers & Movements */}
              <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 sm:p-5 space-y-3">
                <h3 className="text-sm font-bold text-[#1E162B]">
                  Subsequent Transfers &amp; Movements for{' '}
                  {batchLookupResult.batch.referenceCode} (
                  {batchLookupResult.movements.length})
                </h3>
                {batchLookupResult.movements.length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">
                    No movements recorded after this receipt.
                  </p>
                ) : (
                  <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                          <th className="py-2.5 px-3">Date &amp; Time</th>
                          <th className="py-2.5 px-3">Type</th>
                          <th className="py-2.5 px-3">Location</th>
                          <th className="py-2.5 px-3 text-right">Quantity</th>
                          <th className="py-2.5 px-3">By</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#7F58AF]/10">
                        {batchLookupResult.movements.map((mv) => (
                          <tr key={mv.id} className="hover:bg-[#FAF9F6]">
                            <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                              {new Date(mv.createdAt)
                                .toISOString()
                                .replace('T', ' ')
                                .slice(0, 16)}
                            </td>
                            <td className="py-2 px-3 font-semibold text-[#1E162B]">
                              {mv.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' ? (
                                <span className="inline-flex items-center gap-1">
                                  S1 <ArrowRight className="w-3 h-3" /> S2
                                </span>
                              ) : (
                                mv.movementType
                              )}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-600">
                              {mv.stockLocation || '—'}
                            </td>
                            <td className="py-2 px-3 text-right font-mono font-bold text-[#1E162B] whitespace-nowrap">
                              {mv.quantity > 0 ? `+${mv.quantity}` : mv.quantity}{' '}
                              PCS
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-600">
                              {mv.createdBy || '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Filter & Export Bar */}
          <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
                <button
                  type="button"
                  onClick={() => setDateFilterMode('TODAY')}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    dateFilterMode === 'TODAY'
                      ? 'bg-[#7F58AF] text-white'
                      : 'text-slate-600 hover:text-[#7F58AF]'
                  }`}
                >
                  Today ({todayIso})
                </button>
                <button
                  type="button"
                  onClick={() => setDateFilterMode('ALL')}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                    dateFilterMode === 'ALL'
                      ? 'bg-[#7F58AF] text-white'
                      : 'text-slate-600 hover:text-[#7F58AF]'
                  }`}
                >
                  All Dates
                </button>
                <div className="flex items-center gap-1 pl-1">
                  <Calendar className="w-3.5 h-3.5 text-[#7F58AF]" />
                  <input
                    type="date"
                    value={customDate}
                    onChange={(e) => {
                      setCustomDate(e.target.value);
                      setDateFilterMode('CUSTOM');
                    }}
                    className="px-2 py-1 text-xs font-mono font-bold text-[#1E162B] bg-white border border-[#7F58AF]/30 rounded-lg focus:outline-none focus:border-[#7F58AF]"
                  />
                </div>
              </div>

              <div className="flex items-center gap-1 p-1 bg-[#FAF9F6] border border-[#7F58AF]/20 rounded-xl">
                {(['ALL', 'LHD', 'RHD'] as const).map((drv) => (
                  <button
                    key={drv}
                    type="button"
                    onClick={() => setDriveFilter(drv)}
                    className={`px-2.5 py-1.5 text-xs font-bold rounded-lg transition-colors cursor-pointer ${
                      driveFilter === drv
                        ? 'bg-[#7F58AF] text-white'
                        : 'text-slate-600 hover:text-[#7F58AF]'
                    }`}
                  >
                    {drv}
                  </button>
                ))}
              </div>

              {selectedOperator && (
                <button
                  type="button"
                  onClick={() => setSelectedOperator(null)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#E84D8A] text-white text-xs font-mono font-bold cursor-pointer"
                >
                  <span>Operator: {selectedOperator}</span>
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-4 h-4 text-[#7F58AF] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search operator, serial, ref..."
                  className="pl-9 pr-3 py-2 text-xs bg-[#FAF9F6] border border-[#7F58AF]/30 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                />
              </div>

              <button
                type="button"
                onClick={handleExportCsv}
                disabled={filteredEntries.length === 0}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-[#1E162B] bg-[#FEB326] hover:opacity-95 disabled:opacity-40 rounded-xl transition-colors cursor-pointer whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>

              <button
                type="button"
                onClick={handleDownloadDailyReportPdf}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-[#7F58AF] hover:bg-[#6B469B] rounded-xl transition-colors cursor-pointer whitespace-nowrap"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Daily Report PDF</span>
              </button>

              <button
                type="button"
                onClick={onRefresh}
                disabled={isLoading}
                aria-label="Refresh traceability"
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-[#1E162B] bg-[#FAF9F6] hover:bg-[#7F58AF]/10 border border-[#7F58AF]/25 rounded-xl transition-colors cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 text-[#7F58AF] ${
                    isLoading ? 'animate-spin' : ''
                  }`}
                />
              </button>
            </div>
          </div>

          {/* 4 Summary Readouts */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#7F58AF] uppercase block">
                  Produced
                </span>
                <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B] mt-0.5">
                  {totalPiecesProduced}{' '}
                  <span className="text-xs font-normal text-slate-500">PCS</span>
                </p>
              </div>
              <PackageCheck className="w-5 h-5 text-[#7F58AF]" />
            </div>

            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#E84D8A] uppercase block">
                  Operators
                </span>
                <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B] mt-0.5">
                  {totalUniqueOperators}{' '}
                  <span className="text-xs font-mono font-semibold text-slate-500">
                    (A:{uniqueFaceAOperators} · B:{uniqueFaceBOperators})
                  </span>
                </p>
              </div>
              <Users className="w-5 h-5 text-[#E84D8A]" />
            </div>

            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#64C5EB] uppercase block">
                  LHD / RHD Split
                </span>
                <p className="text-lg font-extrabold font-mono tabular-nums text-[#1E162B] mt-1">
                  LHD {lhdPieces} <span className="text-slate-400">/</span> RHD{' '}
                  {rhdPieces}
                </p>
              </div>
              <span className="font-mono font-bold text-xs text-slate-500">
                L/R
              </span>
            </div>

            <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-4 flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#FEB326] uppercase block">
                  References
                </span>
                <p className="text-2xl font-extrabold font-mono tabular-nums text-[#1E162B] mt-0.5">
                  {referenceSummaryRows.length}{' '}
                  <span className="text-xs font-normal text-slate-500">
                    / 12
                  </span>
                </p>
              </div>
              <Layers className="w-5 h-5 text-[#FEB326]" />
            </div>
          </div>

          {/* Operator & Reference Summary Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-6 bg-white border border-[#7F58AF]/20 rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#1E162B]">
                  Operators (Face A &amp; Face B)
                </h2>
                <span className="text-xs font-mono font-semibold text-[#7F58AF]">
                  {operatorRows.length}
                </span>
              </div>

              {operatorRows.length === 0 ? (
                <div className="py-8 text-center border border-dashed border-[#7F58AF]/25 rounded-xl bg-[#FAF9F6] text-xs font-semibold text-slate-500">
                  No operator activity for this period.
                </div>
              ) : (
                <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                        <th className="py-2.5 px-3">Operator</th>
                        <th className="py-2.5 px-3 text-center">Face A</th>
                        <th className="py-2.5 px-3 text-center">Face B</th>
                        <th className="py-2.5 px-3 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                      {operatorRows.map((op) => {
                        const isSelected = selectedOperator === op.operatorId;
                        return (
                          <tr
                            key={op.operatorId}
                            onClick={() =>
                              setSelectedOperator(
                                isSelected ? null : op.operatorId
                              )
                            }
                            className={`cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-[#7F58AF]/15'
                                : 'hover:bg-[#FAF9F6]'
                            }`}
                          >
                            <td className="py-2.5 px-3 font-mono font-bold text-[#1E162B]">
                              {op.operatorId}
                            </td>
                            <td className="py-2.5 px-3 text-center font-mono tabular-nums font-semibold text-[#E84D8A]">
                              {op.faceACount} PCS
                            </td>
                            <td className="py-2.5 px-3 text-center font-mono tabular-nums font-semibold text-[#7F58AF]">
                              {op.faceBCount} PCS
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums font-extrabold text-[#1E162B]">
                              {op.totalPieces} PCS
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="lg:col-span-6 bg-white border border-[#7F58AF]/20 rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-[#1E162B]">
                  Produced by Reference
                </h2>
                <span className="text-xs font-mono font-semibold text-[#7F58AF]">
                  {referenceSummaryRows.length}
                </span>
              </div>

              {referenceSummaryRows.length === 0 ? (
                <div className="py-8 text-center border border-dashed border-[#7F58AF]/25 rounded-xl bg-[#FAF9F6] text-xs font-semibold text-slate-500">
                  No production for this filter.
                </div>
              ) : (
                <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-[11px] font-semibold text-[#7F58AF]">
                        <th className="py-2.5 px-3">Reference</th>
                        <th className="py-2.5 px-3">Part &amp; Color</th>
                        <th className="py-2.5 px-3">Operators (A / B)</th>
                        <th className="py-2.5 px-3 text-right">Produced</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                      {referenceSummaryRows.map((row) => (
                        <tr key={row.reference} className="hover:bg-[#FAF9F6]">
                          <td className="py-2.5 px-3 font-mono font-bold text-[#1E162B]">
                            {row.reference}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className="font-semibold text-[#7F58AF] block">
                              {row.denomination.replace(/^BEZEL\s+/i, '')}
                            </span>
                            <span className="text-[11px] text-slate-600">
                              {row.color}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">
                            <div>
                              A: {Array.from(row.operatorsA).join(', ') || '—'}
                            </div>
                            <div>
                              B: {Array.from(row.operatorsB).join(', ') || '—'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums font-extrabold text-[#1E162B]">
                            {row.totalQty} PCS
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* Piece-by-Piece QR Traceability Table */}
          <div className="bg-white border border-[#7F58AF]/20 rounded-2xl p-5 space-y-3.5">
            <h2 className="text-sm font-bold text-[#1E162B]">
              Produced Pieces &amp; QR Serials ({filteredEntries.length})
            </h2>

            {filteredEntries.length === 0 ? (
              <div className="py-10 text-center border border-dashed border-[#7F58AF]/30 rounded-xl bg-[#FAF9F6] text-xs font-semibold text-slate-500">
                No validated pieces match the current filter.
              </div>
            ) : (
              <div className="overflow-x-auto border border-[#7F58AF]/20 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#7F58AF]/20 bg-[#FAF9F6] text-xs font-semibold text-[#7F58AF]">
                      <th className="py-3 px-3.5">Serial</th>
                      <th className="py-3 px-3.5">Reference</th>
                      <th className="py-3 px-3.5">Part &amp; Color</th>
                      <th className="py-3 px-3.5">Face A</th>
                      <th className="py-3 px-3.5">Face B</th>
                      <th className="py-3 px-3.5">Date &amp; Time</th>
                      <th className="py-3 px-3.5 text-right">QR Label</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#7F58AF]/10 text-xs">
                    {filteredEntries.map((entry) => (
                      <tr key={entry.id} className="hover:bg-[#FAF9F6]">
                        <td className="py-2.5 px-3.5 font-mono font-bold text-[#7F58AF] whitespace-nowrap">
                          {entry.serialNumber || `#${entry.movementId}`}
                        </td>
                        <td className="py-2.5 px-3.5 font-mono font-bold text-[#1E162B] whitespace-nowrap">
                          {entry.reference}
                        </td>
                        <td className="py-2.5 px-3.5">
                          <span className="font-semibold text-[#1E162B]">
                            {entry.denomination}
                          </span>
                          <span className="mx-1.5 text-slate-400">·</span>
                          <span className="text-[#7F58AF] font-medium">
                            {entry.color}
                          </span>
                        </td>
                        <td className="py-2.5 px-3.5 font-mono font-semibold text-[#E84D8A] whitespace-nowrap">
                          {entry.operatorFaceA ? (
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedOperator(entry.operatorFaceA || null)
                              }
                              className="hover:underline cursor-pointer"
                            >
                              {entry.operatorFaceA}
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2.5 px-3.5 font-mono font-semibold text-[#1E162B] whitespace-nowrap">
                          {entry.operatorFaceB ? (
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedOperator(entry.operatorFaceB || null)
                              }
                              className="hover:underline cursor-pointer"
                            >
                              {entry.operatorFaceB}
                            </button>
                          ) : (
                            entry.operatorId || '—'
                          )}
                        </td>
                        <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-600 whitespace-nowrap">
                          {new Date(entry.createdAt)
                            .toISOString()
                            .replace('T', ' ')
                            .slice(0, 16)}
                        </td>
                        <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              void import(
                                '../scanner/SingleQrProductionView.tsx'
                              ).then(({ generateAndDownloadPieceLabelPdf }) =>
                                generateAndDownloadPieceLabelPdf({
                                  reference: entry.reference,
                                  denomination: entry.denomination,
                                  color: entry.color,
                                  serialNumber:
                                    entry.serialNumber ||
                                    `SN-${entry.movementId}`,
                                  operatorFaceA: entry.operatorFaceA || '-',
                                  operatorFaceB: entry.operatorFaceB || '-',
                                  qrPayload: entry.qrCode,
                                  createdAt: entry.createdAt,
                                })
                              );
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#7F58AF] hover:bg-[#6B469B] text-white text-[11px] font-bold cursor-pointer"
                          >
                            <Printer className="w-3 h-3" />
                            <span>PDF</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
