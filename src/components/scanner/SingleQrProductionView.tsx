import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  CheckCircle2,
  Printer,
  Download,
  UserCheck,
  Loader2,
} from 'lucide-react';
import {
  DirectProductionMaterialBalances,
  PlasticPartWithStock,
  ProductionEntryRecord,
  ProductWithStock,
  PvcProductWithStock,
  QrCodeRecord,
} from '../../types/index.ts';
import { notifyQrError } from '../../lib/swal.ts';
import { generateIdempotencyKey } from '../../services/stockService.ts';

interface QuickTransferTarget {
  category: 'PVC' | 'PLASTIC_PART';
  productId?: number | null;
  plasticPartId?: number | null;
}

interface SingleQrProductionViewProps {
  products: ProductWithStock[];
  pvcStock?: PvcProductWithStock[];
  plasticPartsStock?: PlasticPartWithStock[];
  isLoadingStock?: boolean;
  isSubmittingId: number | null;
  errorMessage: string | null;
  onQuickTransfer?: (target: QuickTransferTarget) => void;
  onValidateProduction: (params: {
    product: ProductWithStock;
    operatorFaceA: string;
    operatorFaceB: string;
    idempotencyKey?: string;
  }) => Promise<{
    product: ProductWithStock;
    entry: ProductionEntryRecord;
    qrRecord: QrCodeRecord;
    updatedMaterialBalances?: DirectProductionMaterialBalances;
  } | null>;
  onDismissError: () => void;
}

const COLOR_ORDER = ['COSMIC BLUE', 'MISTRAL', 'TITAN BLACK'];

function sortByColorOrder(items: ProductWithStock[]): ProductWithStock[] {
  return [...items].sort((a, b) => {
    const idxA = COLOR_ORDER.indexOf(a.color.toUpperCase());
    const idxB = COLOR_ORDER.indexOf(b.color.toUpperCase());
    const orderA = idxA === -1 ? 99 : idxA;
    const orderB = idxB === -1 ? 99 : idxB;
    return orderA - orderB;
  });
}

export function formatQrDateString(isoOrDate?: string | Date): string {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

export function buildPieceQrPayload(params: {
  reference: string;
  denomination: string;
  color: string;
  serialNumber: string;
  operatorFaceA: string;
  operatorFaceB: string;
  dateStr: string;
}): string {
  return `REF: ${params.reference} | PART: ${params.denomination} | COLOR: ${params.color} | SN: ${params.serialNumber} | FACE A: ${params.operatorFaceA} | FACE B: ${params.operatorFaceB} | DATE: ${params.dateStr} | QTY: 1 PCS`;
}

/**
 * Ultra-fast synchronous SVG-only QR generator (~2-5ms, zero offscreen <canvas> or PNG encoding).
 * Both `#pomos-print-only-sticker` and the preview card render inline `<svg><path>` directly.
 */
export function generateQrSvgSync(payload: string): {
  svgViewBox: string;
  svgPath: string;
} {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const moduleCount = qr.modules.size;
  const margin = 1;
  const totalModules = moduleCount + margin * 2;

  const pathSegments: string[] = [];
  for (let r = 0; r < moduleCount; r++) {
    for (let c = 0; c < moduleCount; c++) {
      if (qr.modules.get(r, c)) {
        pathSegments.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  return {
    svgViewBox: `0 0 ${totalModules} ${totalModules}`,
    svgPath: pathSegments.join(''),
  };
}

/**
 * Synchronously generates both an inline SVG vector path (`svgViewBox` + `svgPath`)
 * and a PNG data URL when needed (e.g., for lazy PDF export).
 */
export function generateQrSync(payload: string): {
  svgViewBox: string;
  svgPath: string;
  qrDataUrl: string;
} {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const moduleCount = qr.modules.size;
  const margin = 1;
  const totalModules = moduleCount + margin * 2;
  const scale = 6;
  const canvasSize = totalModules * scale;

  const canvas = document.createElement('canvas');
  canvas.width = canvasSize;
  canvas.height = canvasSize;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasSize, canvasSize);
    ctx.fillStyle = '#000000';
  }

  const pathSegments: string[] = [];
  for (let r = 0; r < moduleCount; r++) {
    for (let c = 0; c < moduleCount; c++) {
      if (qr.modules.get(r, c)) {
        const x = c + margin;
        const y = r + margin;
        pathSegments.push(`M${x},${y}h1v1h-1z`);
        if (ctx) {
          ctx.fillRect(x * scale, y * scale, scale, scale);
        }
      }
    }
  }

  return {
    svgViewBox: `0 0 ${totalModules} ${totalModules}`,
    svgPath: pathSegments.join(''),
    qrDataUrl: ctx ? canvas.toDataURL('image/png') : '',
  };
}

export function generateQrDataUrlSync(payload: string): string {
  return generateQrSync(payload).qrDataUrl;
}

/**
 * Generates a compact 25mm x 25mm micro-QR PDF sticker containing ONLY the QR code,
 * Serial Number, and Reference (while Face A, Face B, Part/Color, and Date/Time
 * are stored inside the QR code itself).
 */
export async function generateAndDownloadPieceLabelPdf(params: {
  reference: string;
  denomination: string;
  color: string;
  serialNumber: string;
  operatorFaceA: string;
  operatorFaceB: string;
  qrPayload: string;
  qrDataUrl?: string;
  createdAt?: string;
}): Promise<string> {
  const qrDataUrl =
    params.qrDataUrl || generateQrDataUrlSync(params.qrPayload);

  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: [25, 25],
  });

  const qrSize = 17.5;
  const qrX = (25 - qrSize) / 2;
  const qrY = 1.4;
  doc.addImage(qrDataUrl, 'PNG', qrX, qrY, qrSize, qrSize);

  doc.setFont('courier', 'bold');
  doc.setFontSize(5.5);
  doc.setTextColor(0, 0, 0);
  doc.text(params.serialNumber, 12.5, 21.0, { align: 'center' });

  doc.setFont('courier', 'normal');
  doc.setFontSize(4.2);
  doc.text(params.reference, 12.5, 23.3, { align: 'center' });

  doc.autoPrint({ variant: 'non-conform' });

  const fileName = `POMOS-LABEL-${params.reference}-${params.serialNumber}.pdf`;
  doc.save(fileName);
  return qrDataUrl;
}

export const SingleQrProductionView: React.FC<SingleQrProductionViewProps> = ({
  products,
  pvcStock = [],
  plasticPartsStock = [],
  isLoadingStock = false,
  isSubmittingId,
  onQuickTransfer,
  onValidateProduction,
}) => {
  const [driveConfig, setDriveConfig] = useState<'LHD' | 'RHD'>('LHD');
  const [selectedProductId, setSelectedProductId] = useState<number | null>(
    null
  );
  const [operatorFaceA, setOperatorFaceA] = useState<string>('');
  const [operatorFaceB, setOperatorFaceB] = useState<string>('');
  const [lastValidatedLabel, setLastValidatedLabel] = useState<{
    reference: string;
    denomination: string;
    color: string;
    serialNumber: string;
    operatorFaceA: string;
    operatorFaceB: string;
    dateStr: string;
    qrPayload: string;
    svgViewBox: string;
    svgPath: string;
    createdAt: string;
  } | null>(null);

  const attemptIdempotencyKeyRef = useRef<string | null>(null);
  const faceAInputRef = useRef<HTMLInputElement | null>(null);
  const printSvgRef = useRef<SVGSVGElement | null>(null);
  const printSvgPathRef = useRef<SVGPathElement | null>(null);
  const printSerialRef = useRef<HTMLDivElement | null>(null);
  const printReferenceRef = useRef<HTMLDivElement | null>(null);

  const triggerSynchronousPrint = (
    labelData: {
      reference: string;
      serialNumber: string;
      svgViewBox: string;
      svgPath: string;
    },
    deferPaint = false
  ) => {
    if (printSvgRef.current) {
      printSvgRef.current.setAttribute('viewBox', labelData.svgViewBox);
    }
    if (printSvgPathRef.current) {
      printSvgPathRef.current.setAttribute('d', labelData.svgPath);
    }
    if (printSerialRef.current) {
      printSerialRef.current.textContent = labelData.serialNumber;
    }
    if (printReferenceRef.current) {
      printReferenceRef.current.textContent = labelData.reference;
    }

    const invokePrint = () => {
      window.focus();
      window.print();
    };

    if (deferPaint) {
      window.requestAnimationFrame(() => {
        window.setTimeout(invokePrint, 0);
      });
    } else {
      invokePrint();
    }
  };

  const { driverProducts, passengerProducts } = useMemo(() => {
    const driveFiltered = products.filter((p) =>
      p.denomination.toUpperCase().includes(driveConfig)
    );
    return {
      driverProducts: sortByColorOrder(
        driveFiltered.filter((p) => p.denomination.toUpperCase().includes('DRIVER'))
      ),
      passengerProducts: sortByColorOrder(
        driveFiltered.filter((p) =>
          p.denomination.toUpperCase().includes('PASSENGER')
        )
      ),
    };
  }, [products, driveConfig]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedProductId) || null,
    [products, selectedProductId]
  );

  const selectedPvcMaterial = useMemo(
    () =>
      selectedProduct
        ? pvcStock.find((p) => p.id === selectedProduct.id) || null
        : null,
    [pvcStock, selectedProduct]
  );

  const expectedPlasticPartCode = useMemo(() => {
    if (selectedPvcMaterial?.compatiblePlasticPartCode) {
      return selectedPvcMaterial.compatiblePlasticPartCode;
    }
    if (!selectedProduct) return null;
    const upper = selectedProduct.denomination.toUpperCase();
    const drive = upper.includes('RHD')
      ? 'RHD'
      : upper.includes('LHD')
      ? 'LHD'
      : null;
    const side = upper.includes('PASSENGER')
      ? 'PASSENGER'
      : upper.includes('DRIVER')
      ? 'DRIVER'
      : null;
    return drive && side ? `PLASTIC-${side}-${drive}` : null;
  }, [selectedPvcMaterial, selectedProduct]);

  const selectedPlasticPartMaterial = useMemo(
    () =>
      expectedPlasticPartCode
        ? plasticPartsStock.find((pp) => pp.code === expectedPlasticPartCode) ||
          null
        : null,
    [plasticPartsStock, expectedPlasticPartCode]
  );

  const linePvcBalance = selectedPvcMaterial?.productionLineStockBalance ?? 0;
  const whsePvcBalance = selectedPvcMaterial?.warehouseStockBalance ?? 0;
  const linePpBalance =
    selectedPlasticPartMaterial?.productionLineStockBalance ?? 0;
  const whsePpBalance =
    selectedPlasticPartMaterial?.warehouseStockBalance ?? 0;
  const materialsLoaded =
    !isLoadingStock && pvcStock.length > 0 && plasticPartsStock.length > 0;
  const missingPvc = materialsLoaded && linePvcBalance < 1;
  const missingPp = materialsLoaded && linePpBalance < 1;
  const hasInsufficientLineMaterials = missingPvc || missingPp;

  useEffect(() => {
    if (
      !selectedProduct ||
      !selectedProduct.denomination.toUpperCase().includes(driveConfig)
    ) {
      const firstInDrive = driverProducts[0] || passengerProducts[0] || null;
      if (firstInDrive) {
        setSelectedProductId(firstInDrive.id);
        attemptIdempotencyKeyRef.current = null;
      }
    }
  }, [driveConfig, driverProducts, passengerProducts, selectedProduct]);

  const handleSelectReference = (product: ProductWithStock) => {
    setSelectedProductId(product.id);
    attemptIdempotencyKeyRef.current = null;
    window.setTimeout(() => {
      faceAInputRef.current?.focus();
    }, 10);
  };

  const handleValidateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProduct || isSubmittingId !== null) return;

    const cleanFaceA = operatorFaceA.trim().toUpperCase();
    const cleanFaceB = operatorFaceB.trim().toUpperCase();

    if (!cleanFaceA || !cleanFaceB) {
      notifyQrError(
        'Missing Operator ID',
        'Please enter both Operator ID Face A and Face B.'
      );
      return;
    }

    if (!attemptIdempotencyKeyRef.current) {
      attemptIdempotencyKeyRef.current = generateIdempotencyKey('prod');
    }

    const res = await onValidateProduction({
      product: selectedProduct,
      operatorFaceA: cleanFaceA,
      operatorFaceB: cleanFaceB,
      idempotencyKey: attemptIdempotencyKeyRef.current,
    });

    if (!res) {
      return;
    }

    attemptIdempotencyKeyRef.current = null;

    const serverDateStr = formatQrDateString(res.entry.createdAt);
    const syncedQr = generateQrSvgSync(res.qrRecord.uniqueToken);
    const syncedLabel = {
      reference: res.product.reference,
      denomination: res.product.denomination,
      color: res.product.color,
      serialNumber: res.qrRecord.serialNumber,
      operatorFaceA: cleanFaceA,
      operatorFaceB: cleanFaceB,
      dateStr: serverDateStr,
      qrPayload: res.qrRecord.uniqueToken,
      svgViewBox: syncedQr.svgViewBox,
      svgPath: syncedQr.svgPath,
      createdAt: res.entry.createdAt,
    };

    setLastValidatedLabel(syncedLabel);
    triggerSynchronousPrint(syncedLabel, true);
  };

  const renderReferenceCard = (product: ProductWithStock) => {
    const isSelected = selectedProduct?.id === product.id;

    return (
      <button
        key={product.id}
        type="button"
        onClick={() => handleSelectReference(product)}
        className={`group w-full min-w-0 text-left bg-white border-2 rounded-2xl p-3 flex flex-col justify-between gap-2.5 transition-colors duration-75 cursor-pointer ${
          isSelected
            ? 'border-[#7F58AF] ring-2 ring-[#7F58AF]/25 bg-[#7F58AF]/[0.03]'
            : 'border-[#7F58AF]/20 hover:border-[#7F58AF]'
        }`}
      >
        <div className="flex items-center justify-between gap-2 text-[11px] min-w-0">
          <span
            className={`font-bold uppercase tracking-wide truncate ${
              isSelected ? 'text-[#7F58AF]' : 'text-slate-600'
            }`}
          >
            {product.color}
          </span>
          <span className="font-mono tabular-nums font-bold text-[#1E162B] shrink-0">
            {product.stockBalance} PCS
          </span>
        </div>

        <div className="w-full rounded-xl bg-[#FAF9F6] p-1.5 flex items-center justify-center">
          <img
            src={product.imageUrl}
            alt={`${product.reference} - ${product.color}`}
            referrerPolicy="no-referrer"
            className="w-full h-16 sm:h-20 object-contain rounded-lg"
          />
        </div>

        <p
          className={`w-full text-center font-mono tabular-nums text-xs font-extrabold truncate pt-0.5 ${
            isSelected ? 'text-[#7F58AF]' : 'text-[#1E162B]'
          }`}
        >
          {product.reference}
        </p>
      </button>
    );
  };

  const renderSideColumn = (
    sideTitle: 'DRIVER' | 'PASSENGER',
    sideProducts: ProductWithStock[],
    headerBgClass: string
  ) => {
    const topPair = sideProducts.slice(0, 2);
    const bottomSingle = sideProducts.slice(2, 3);

    return (
      <div className="flex flex-col items-center space-y-3 bg-white border border-[#7F58AF]/20 rounded-2xl p-3.5 sm:p-4 min-w-0">
        <div
          className={`w-full py-2.5 px-4 rounded-xl text-center text-white font-display text-base sm:text-lg font-extrabold tracking-wider uppercase ${headerBgClass}`}
        >
          {sideTitle}
        </div>

        <div className="w-full space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {topPair.map((prod) => renderReferenceCard(prod))}
          </div>

          {bottomSingle.length > 0 && (
            <div className="flex justify-center">
              <div className="w-full sm:w-[calc(50%-0.375rem)]">
                {bottomSingle.map((prod) => renderReferenceCard(prod))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Permanently Mounted 25mm x 25mm Print-Only Vector SVG Sticker for Instant Printing */}
      <div
        id="pomos-print-only-sticker"
        className="hidden print:flex flex-col items-center justify-center text-center bg-white text-black font-mono"
      >
        <svg
          ref={printSvgRef}
          viewBox={lastValidatedLabel?.svgViewBox || '0 0 43 43'}
          shapeRendering="crispEdges"
          style={{
            width: '17.5mm',
            height: '17.5mm',
            display: 'block',
          }}
        >
          <path
            ref={printSvgPathRef}
            d={lastValidatedLabel?.svgPath || ''}
            fill="#000000"
          />
        </svg>
        <div
          ref={printSerialRef}
          style={{
            marginTop: '0.5mm',
            fontSize: '5.5pt',
            fontWeight: 700,
            lineHeight: 1.05,
          }}
        >
          {lastValidatedLabel?.serialNumber || ''}
        </div>
        <div
          ref={printReferenceRef}
          style={{
            marginTop: '0.3mm',
            fontSize: '4.2pt',
            fontWeight: 700,
            lineHeight: 1.05,
          }}
        >
          {lastValidatedLabel?.reference || ''}
        </div>
      </div>

      <div className="no-print-sticker grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-8 space-y-4 min-w-0">
          <div className="grid grid-cols-2 gap-3 max-w-md mx-auto">
            {(['LHD', 'RHD'] as const).map((type) => {
              const isSelected = driveConfig === type;
              return (
                <button
                  key={type}
                  type="button"
                  onClick={() => setDriveConfig(type)}
                  className={`py-2.5 px-6 rounded-xl text-lg sm:text-xl font-extrabold tracking-widest uppercase transition-colors duration-75 cursor-pointer border-2 whitespace-nowrap ${
                    isSelected
                      ? 'bg-[#7F58AF] text-white border-[#7F58AF]'
                      : 'bg-white text-[#1E162B] border-[#7F58AF]/30 hover:border-[#7F58AF]'
                  }`}
                >
                  {type}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {renderSideColumn('DRIVER', driverProducts, 'bg-[#E84D8A]')}
            {renderSideColumn(
              'PASSENGER',
              passengerProducts,
              'bg-[#64C5EB] !text-[#1E162B]'
            )}
          </div>
        </div>

        <div className="xl:col-span-4 space-y-4 xl:sticky xl:top-4 min-w-0">
          <div className="bg-white border-2 border-[#7F58AF] rounded-2xl p-4 sm:p-5 space-y-4">
            {selectedProduct ? (
              <form onSubmit={handleValidateSubmit} className="space-y-4">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-bold uppercase text-[#7F58AF]">
                      {selectedProduct.color}
                    </span>
                    <span className="font-mono tabular-nums font-bold text-[#1E162B]">
                      S3 Finished: {selectedProduct.stockBalance} PCS
                    </span>
                  </div>

                  <div className="w-full rounded-xl bg-[#FAF9F6] p-2.5 flex items-center justify-center">
                    <img
                      src={selectedProduct.imageUrl}
                      alt={selectedProduct.reference}
                      referrerPolicy="no-referrer"
                      className="w-full h-24 object-contain rounded-lg"
                    />
                  </div>

                  <div>
                    <p className="text-lg font-extrabold font-mono tabular-nums text-[#1E162B]">
                      {selectedProduct.reference}
                    </p>
                    <p className="text-xs font-semibold text-slate-600">
                      {selectedProduct.denomination}
                    </p>
                  </div>
                </div>

                {/* S2 Production Line Material Check (1 PVC + 1 Plastic Part) */}
                <div
                  className={`rounded-xl border p-3 space-y-2 text-xs ${
                    hasInsufficientLineMaterials
                      ? 'bg-[#E84D8A]/10 border-[#E84D8A]/40'
                      : 'bg-[#FAF9F6] border-[#7F58AF]/20'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-[#1E162B]">
                      S2 Line Materials (1 each)
                    </span>
                    {materialsLoaded && (
                      <span
                        className={`font-bold ${
                          hasInsufficientLineMaterials
                            ? 'text-[#E84D8A]'
                            : 'text-emerald-700'
                        }`}
                      >
                        {hasInsufficientLineMaterials ? 'Need stock on S2' : 'Ready'}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                    <span className="truncate font-semibold text-[#1E162B]">
                      PVC · {selectedProduct.reference}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`font-bold ${
                          missingPvc ? 'text-[#E84D8A]' : 'text-[#1E162B]'
                        }`}
                      >
                        {materialsLoaded ? `${linePvcBalance} on S2` : '...'}
                        {materialsLoaded ? (
                          <span className="text-[11px] font-normal text-slate-500 ml-1">
                            ({whsePvcBalance} in S1)
                          </span>
                        ) : null}
                      </span>
                      {missingPvc && onQuickTransfer && selectedPvcMaterial && (
                        <button
                          type="button"
                          onClick={() =>
                            onQuickTransfer({
                              category: 'PVC',
                              productId: selectedPvcMaterial.id,
                            })
                          }
                          className="px-2 py-0.5 rounded-md bg-[#7F58AF] hover:bg-[#6B469B] text-white font-sans text-[11px] font-bold cursor-pointer whitespace-nowrap"
                        >
                          Transfer S1 → S2
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                    <span className="truncate font-semibold text-[#1E162B]">
                      {expectedPlasticPartCode || 'PLASTIC PART'}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`font-bold ${
                          missingPp ? 'text-[#E84D8A]' : 'text-[#1E162B]'
                        }`}
                      >
                        {materialsLoaded ? `${linePpBalance} on S2` : '...'}
                        {materialsLoaded ? (
                          <span className="text-[11px] font-normal text-slate-500 ml-1">
                            ({whsePpBalance} in S1)
                          </span>
                        ) : null}
                      </span>
                      {missingPp &&
                        onQuickTransfer &&
                        selectedPlasticPartMaterial && (
                          <button
                            type="button"
                            onClick={() =>
                              onQuickTransfer({
                                category: 'PLASTIC_PART',
                                plasticPartId: selectedPlasticPartMaterial.id,
                              })
                            }
                            className="px-2 py-0.5 rounded-md bg-[#7F58AF] hover:bg-[#6B469B] text-white font-sans text-[11px] font-bold cursor-pointer whitespace-nowrap"
                          >
                            Transfer S1 → S2
                          </button>
                        )}
                    </div>
                  </div>
                </div>

                {/* Operator Face A & Face B Inputs */}
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-3 pt-2 border-t border-[#7F58AF]/15">
                  <div>
                    <label
                      htmlFor="operator-face-a-input"
                      className="flex items-center gap-1.5 text-xs font-bold text-[#1E162B] uppercase mb-1"
                    >
                      <UserCheck className="w-3.5 h-3.5 text-[#E84D8A]" />
                      <span>Operator Face A</span>
                    </label>
                    <input
                      ref={faceAInputRef}
                      id="operator-face-a-input"
                      type="text"
                      value={operatorFaceA}
                      onChange={(e) => {
                        setOperatorFaceA(e.target.value.toUpperCase());
                        attemptIdempotencyKeyRef.current = null;
                      }}
                      placeholder="Face A ID"
                      className="w-full px-3 py-2 text-sm font-mono font-bold text-[#1E162B] bg-[#FAF9F6] border-2 border-[#7F58AF]/35 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="operator-face-b-input"
                      className="flex items-center gap-1.5 text-xs font-bold text-[#1E162B] uppercase mb-1"
                    >
                      <UserCheck className="w-3.5 h-3.5 text-[#64C5EB]" />
                      <span>Operator Face B</span>
                    </label>
                    <input
                      id="operator-face-b-input"
                      type="text"
                      value={operatorFaceB}
                      onChange={(e) => {
                        setOperatorFaceB(e.target.value.toUpperCase());
                        attemptIdempotencyKeyRef.current = null;
                      }}
                      placeholder="Face B ID"
                      className="w-full px-3 py-2 text-sm font-mono font-bold text-[#1E162B] bg-[#FAF9F6] border-2 border-[#7F58AF]/35 rounded-xl focus:outline-none focus:bg-white focus:border-[#7F58AF]"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmittingId !== null}
                  className="w-full py-3.5 px-4 rounded-xl bg-[#FEB326] hover:bg-[#F5A614] active:scale-[0.99] text-[#1E162B] font-extrabold text-xs sm:text-sm tracking-wider uppercase flex items-center justify-center gap-2 transition-colors duration-75 cursor-pointer disabled:opacity-65 whitespace-nowrap"
                >
                  {isSubmittingId !== null ? (
                    <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  )}
                  <span>
                    {isSubmittingId !== null
                      ? 'PRODUCING...'
                      : 'PRODUCE (+1 PCS & PRINT QR)'}
                  </span>
                </button>
              </form>
            ) : null}
          </div>

          {lastValidatedLabel && (
            <div className="bg-white border border-[#64C5EB] rounded-2xl p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#7F58AF]">
                  Last Printed Label (25×25mm)
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => triggerSynchronousPrint(lastValidatedLabel)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#7F58AF] hover:bg-[#6B469B] text-white text-xs font-bold cursor-pointer whitespace-nowrap"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      generateAndDownloadPieceLabelPdf(lastValidatedLabel)
                    }
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FAF9F6] hover:bg-[#7F58AF]/10 text-[#1E162B] border border-[#7F58AF]/30 text-xs font-bold cursor-pointer whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>PDF</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-col items-center justify-center p-2 rounded-xl bg-white border border-[#7F58AF]/25 mx-auto max-w-[124px]">
                <svg
                  viewBox={lastValidatedLabel.svgViewBox}
                  shapeRendering="crispEdges"
                  aria-label={lastValidatedLabel.serialNumber}
                  className="w-20 h-20 block"
                >
                  <path d={lastValidatedLabel.svgPath} fill="#000000" />
                </svg>
                <p className="font-mono font-extrabold text-[11px] text-[#1E162B] mt-0.5 tracking-tight leading-tight">
                  {lastValidatedLabel.serialNumber}
                </p>
                <p className="font-mono font-bold text-[9px] text-[#7F58AF] leading-tight">
                  {lastValidatedLabel.reference}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
