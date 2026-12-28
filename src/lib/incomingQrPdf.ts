import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';
import { IncomingMaterialBatchRecord } from '../types/index.ts';
import {
  calculatePackageCountPreview,
  formatIsoDateDdMmYyyy,
  INCOMING_A4_COLS,
  INCOMING_A4_HEIGHT_MM,
  INCOMING_A4_ROWS,
  INCOMING_A4_WIDTH_MM,
  INCOMING_LABEL_HEIGHT_MM,
  INCOMING_LABEL_WIDTH_MM,
  INCOMING_MAX_LABELS_PER_A4_PAGE,
} from './incomingQrHelpers.ts';

export {
  calculatePackageCountPreview,
  formatIsoDateDdMmYyyy,
  INCOMING_A4_COLS,
  INCOMING_A4_HEIGHT_MM,
  INCOMING_A4_ROWS,
  INCOMING_A4_WIDTH_MM,
  INCOMING_LABEL_HEIGHT_MM,
  INCOMING_LABEL_WIDTH_MM,
  INCOMING_MAX_LABELS_PER_A4_PAGE,
};

const MARGIN_X_MM = 6;
const GAP_X_MM = 3.6; // 6*2 + 6*30 + 5*3.6 = 210mm exact
const GRID_TOP_MM = 15;
const GAP_Y_MM = 4; // 15 + 8*30 + 7*4 = 283mm (14mm bottom margin inside 297mm A4)

function fitTextSingleLine(
  doc: jsPDF,
  text: string,
  maxWidthMm: number
): string {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (doc.getTextWidth(clean) <= maxWidthMm) return clean;
  let truncated = clean;
  while (truncated.length > 1 && doc.getTextWidth(`${truncated}..`) > maxWidthMm) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}..`;
}

function drawPageHeader(
  doc: jsPDF,
  params: {
    uniqueReferences: string[];
    uniqueDates: string[];
    totalLabels: number;
    pageNumber: number;
    totalPages: number;
  }
): void {
  doc.setTextColor(0, 0, 0);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  const refSummary =
    params.uniqueReferences.length === 1
      ? `REF: ${params.uniqueReferences[0]}`
      : `${params.uniqueReferences.length} REFERENCES`;
  const dateSummary =
    params.uniqueDates.length === 1
      ? formatIsoDateDdMmYyyy(params.uniqueDates[0])
      : 'MULTIPLE DATES';
  doc.text(
    `POMOS · INCOMING MATERIAL QR LABELS (30mm x 30mm) · ${refSummary} · DATE: ${dateSummary}`,
    MARGIN_X_MM,
    7.5
  );

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  const pageNote =
    params.totalPages > 1
      ? `Sheet ${params.pageNumber}/${params.totalPages} · ${params.totalLabels} labels total · `
      : `${params.totalLabels} label${params.totalLabels === 1 ? '' : 's'} · `;
  doc.text(
    `${pageNote}PRINT AT 100% / ACTUAL SIZE (DO NOT SCALE TO FIT)`,
    MARGIN_X_MM,
    11.5
  );

  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.2);
  doc.line(
    MARGIN_X_MM,
    12.8,
    INCOMING_A4_WIDTH_MM - MARGIN_X_MM,
    12.8
  );
}

function drawQrVectorOnPdf(
  doc: jsPDF,
  payload: string,
  boxX: number,
  boxY: number,
  boxSizeMm: number
): void {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const moduleCount = qr.modules.size;
  const quietZoneModules = 1;
  const totalModules = moduleCount + quietZoneModules * 2;
  const moduleMm = boxSizeMm / totalModules;

  // White quiet-zone background
  doc.setFillColor(255, 255, 255);
  doc.rect(boxX, boxY, boxSizeMm, boxSizeMm, 'F');

  // Crisp pure-black vector QR modules
  doc.setFillColor(0, 0, 0);
  for (let r = 0; r < moduleCount; r++) {
    for (let c = 0; c < moduleCount; c++) {
      if (qr.modules.get(r, c)) {
        doc.rect(
          boxX + (c + quietZoneModules) * moduleMm,
          boxY + (r + quietZoneModules) * moduleMm,
          moduleMm + 0.015,
          moduleMm + 0.015,
          'F'
        );
      }
    }
  }
}

export interface IncomingQrLabelPlacement {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  batchCode: string;
}

export interface GeneratedIncomingQrPdfResult {
  doc: jsPDF;
  pageCount: number;
  labelCount: number;
  singlePageCapacity: number;
  exceedsSinglePage: boolean;
  labelDimensionsMm: { width: number; height: number };
  placements: IncomingQrLabelPlacement[];
}

export function buildIncomingQrLabelsPdf(
  batches: IncomingMaterialBatchRecord[],
  options?: {
    allowMultiPageOverflow?: boolean;
    autoPrint?: boolean;
  }
): GeneratedIncomingQrPdfResult {
  if (!Array.isArray(batches) || batches.length === 0) {
    throw new Error('No incoming material batch labels available to print.');
  }

  const exceedsSinglePage = batches.length > INCOMING_MAX_LABELS_PER_A4_PAGE;
  if (exceedsSinglePage && !options?.allowMultiPageOverflow) {
    throw new Error(
      `Receipt requires ${batches.length} labels, which exceeds the single A4 page limit of ${INCOMING_MAX_LABELS_PER_A4_PAGE} labels at exact 30mm x 30mm size.`
    );
  }

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const totalPages = Math.ceil(
    batches.length / INCOMING_MAX_LABELS_PER_A4_PAGE
  );
  const uniqueReferences = Array.from(
    new Set(batches.map((b) => b.referenceCode).filter(Boolean))
  );
  const uniqueDates = Array.from(
    new Set(batches.map((b) => String(b.deliveryDate).slice(0, 10)).filter(Boolean))
  );
  const placements: IncomingQrLabelPlacement[] = [];

  for (let i = 0; i < batches.length; i++) {
    const pageIndex = Math.floor(i / INCOMING_MAX_LABELS_PER_A4_PAGE);
    const indexOnPage = i % INCOMING_MAX_LABELS_PER_A4_PAGE;

    if (indexOnPage === 0) {
      if (pageIndex > 0) {
        doc.addPage('a4', 'portrait');
      }
      drawPageHeader(doc, {
        uniqueReferences,
        uniqueDates,
        totalLabels: batches.length,
        pageNumber: pageIndex + 1,
        totalPages,
      });
    }

    const col = indexOnPage % INCOMING_A4_COLS;
    const row = Math.floor(indexOnPage / INCOMING_A4_COLS);
    const x =
      MARGIN_X_MM + col * (INCOMING_LABEL_WIDTH_MM + GAP_X_MM);
    const y =
      GRID_TOP_MM + row * (INCOMING_LABEL_HEIGHT_MM + GAP_Y_MM);

    const batch = batches[i];

    // Exact 30mm x 30mm label perimeter (pure black outline on white background)
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.18);
    doc.rect(
      x,
      y,
      INCOMING_LABEL_WIDTH_MM,
      INCOMING_LABEL_HEIGHT_MM,
      'FD'
    );

    // Centered crisp QR encoding unique incoming batch identifier
    const qrSizeMm = 15.0;
    const qrX = x + (INCOMING_LABEL_WIDTH_MM - qrSizeMm) / 2;
    const qrY = y + 1.1;
    drawQrVectorOnPdf(doc, batch.qrPayload || batch.batchCode, qrX, qrY, qrSizeMm);

    const innerPaddingMm = 1.2;
    const usableWidthMm = INCOMING_LABEL_WIDTH_MM - innerPaddingMm * 2;
    const textLeftX = x + innerPaddingMm;

    doc.setTextColor(0, 0, 0);

    // 1. Reference / Material Name
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(4.2);
    doc.text(
      fitTextSingleLine(doc, batch.referenceName.toUpperCase(), usableWidthMm),
      x + INCOMING_LABEL_WIDTH_MM / 2,
      y + 18.7,
      { align: 'center' }
    );

    // 2. Reference Code
    doc.setFont('courier', 'bold');
    doc.setFontSize(4.5);
    doc.text(
      fitTextSingleLine(doc, `REF: ${batch.referenceCode}`, usableWidthMm),
      textLeftX,
      y + 21.1
    );

    // 3. Incoming Date (DD/MM/YYYY)
    doc.setFont('courier', 'normal');
    doc.setFontSize(4.0);
    doc.text(
      fitTextSingleLine(
        doc,
        `INCOMING DATE: ${formatIsoDateDdMmYyyy(batch.deliveryDate)}`,
        usableWidthMm
      ),
      textLeftX,
      y + 23.4
    );

    // 4. Package Quantity (and package # of total)
    doc.setFont('courier', 'bold');
    doc.setFontSize(4.0);
    doc.text(
      fitTextSingleLine(
        doc,
        `PACKAGE QTY: ${batch.packageQuantity} PCS (${batch.packageIndex}/${batch.totalPackages})`,
        usableWidthMm
      ),
      textLeftX,
      y + 25.8
    );

    // 5. Unique Batch ID
    doc.setFont('courier', 'bold');
    doc.setFontSize(3.6);
    doc.text(
      fitTextSingleLine(doc, `BATCH ID: ${batch.batchCode}`, usableWidthMm),
      textLeftX,
      y + 28.2
    );

    placements.push({
      page: pageIndex + 1,
      x,
      y,
      width: INCOMING_LABEL_WIDTH_MM,
      height: INCOMING_LABEL_HEIGHT_MM,
      batchCode: batch.batchCode,
    });
  }

  if (options?.autoPrint) {
    doc.autoPrint({ variant: 'non-conform' });
  }

  return {
    doc,
    pageCount: doc.getNumberOfPages(),
    labelCount: batches.length,
    singlePageCapacity: INCOMING_MAX_LABELS_PER_A4_PAGE,
    exceedsSinglePage,
    labelDimensionsMm: {
      width: INCOMING_LABEL_WIDTH_MM,
      height: INCOMING_LABEL_HEIGHT_MM,
    },
    placements,
  };
}

export function openAndDownloadIncomingQrPdf(
  batches: IncomingMaterialBatchRecord[],
  options?: { allowMultiPageOverflow?: boolean }
): GeneratedIncomingQrPdfResult {
  const result = buildIncomingQrLabelsPdf(batches, {
    allowMultiPageOverflow: options?.allowMultiPageOverflow,
    autoPrint: true,
  });

  const uniqueRefs = Array.from(
    new Set(batches.map((b) => b.referenceCode).filter(Boolean))
  );
  const refPart =
    uniqueRefs.length === 1
      ? uniqueRefs[0]
      : `${uniqueRefs.length}REFS`;
  const datePart = batches[0]?.deliveryDate || new Date().toISOString().slice(0, 10);
  const fileName = `POMOS-INCOMING-QR-${refPart}-${datePart}-${batches.length}LBL.pdf`;

  const blob = result.doc.output('blob');
  const blobUrl = URL.createObjectURL(blob);

  // Trigger silent background print iframe when possible + download fallback
  try {
    let printFrame = document.getElementById(
      'pomos-incoming-qr-print-frame'
    ) as HTMLIFrameElement | null;
    if (!printFrame) {
      printFrame = document.createElement('iframe');
      printFrame.id = 'pomos-incoming-qr-print-frame';
      printFrame.style.position = 'fixed';
      printFrame.style.right = '0';
      printFrame.style.bottom = '0';
      printFrame.style.width = '0';
      printFrame.style.height = '0';
      printFrame.style.border = '0';
      document.body.appendChild(printFrame);
    }
    printFrame.onload = () => {
      try {
        printFrame?.contentWindow?.focus();
        printFrame?.contentWindow?.print();
      } catch {
        // Fallback already downloads PDF cleanly
      }
    };
    printFrame.src = blobUrl;
  } catch {
    // Ignore iframe print restrictions; direct download still completes
  }

  result.doc.save(fileName);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  return result;
}
