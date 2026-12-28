import type SwalType from 'sweetalert2';

export const PALETTE = {
  purple: '#7F58AF',
  cyan: '#64C5EB',
  pink: '#E84D8A',
  amber: '#FEB326',
  dark: '#1E162B',
  bg: '#FAF9F6',
} as const;

let swalModulePromise: Promise<typeof SwalType> | null = null;

async function loadSwal(): Promise<typeof SwalType> {
  if (!swalModulePromise) {
    swalModulePromise = import('sweetalert2').then((m) => m.default);
  }
  return swalModulePromise;
}

export function preloadSwal(): void {
  void loadSwal().catch(() => {});
}

async function getToast() {
  const Swal = await loadSwal();
  return Swal.mixin({
    toast: true,
    position: 'top-end',
    showConfirmButton: false,
    timer: 2600,
    timerProgressBar: true,
    background: '#FFFFFF',
    color: '#1E162B',
  });
}

export async function notifyQrIdentified(params: {
  reference: string;
  denomination: string;
  color: string;
  serialNumber: string;
}) {
  const Toast = await getToast();
  return Toast.fire({
    icon: 'info',
    iconColor: PALETTE.cyan,
    title: `${params.reference} · ${params.serialNumber}`,
    text: `${params.denomination} (${params.color}) — Ready for +1 PCS`,
  });
}

export async function notifyProductionApproved(params: {
  reference: string;
  denomination: string;
  color: string;
  serialNumber: string;
  newStockBalance: number;
}) {
  const Toast = await getToast();
  return Toast.fire({
    icon: 'success',
    iconColor: PALETTE.purple,
    timer: 1400,
    title: `+1 PCS · ${params.reference} (${params.serialNumber})`,
    text: `${params.color} — Stock: ${params.newStockBalance} PCS`,
  });
}

const MODAL_CUSTOM_CLASS = {
  popup: 'rounded-2xl border border-[#7F58AF]/20 shadow-2xl',
  title: '!text-lg !font-extrabold !text-[#1E162B] !tracking-tight !pt-1',
  htmlContainer: '!text-sm !text-slate-600 !leading-relaxed !mt-2',
  actions: '!gap-2.5 !mt-5',
  confirmButton:
    '!rounded-xl !px-5 !py-2.5 !text-xs !font-bold !uppercase !tracking-wider !shadow-none',
  cancelButton:
    '!rounded-xl !px-5 !py-2.5 !text-xs !font-bold !uppercase !tracking-wider !shadow-none',
};

export async function notifyQrError(title: string, message: string) {
  const Swal = await loadSwal();
  const cleanMessage = message
    .replace(/\bPRODUCTION_LINE\b/g, 'S2 Line')
    .replace(/\bWAREHOUSE\b/g, 'S1 Warehouse');

  return Swal.fire({
    icon: 'error',
    iconColor: PALETTE.pink,
    title,
    text: cleanMessage,
    background: '#FFFFFF',
    color: PALETTE.dark,
    width: '28rem',
    padding: '1.5rem',
    confirmButtonText: 'Understood',
    confirmButtonColor: PALETTE.dark,
    customClass: MODAL_CUSTOM_CLASS,
  });
}

export async function notifyInsufficientLineStockModal(params: {
  productReference: string;
  productDenomination: string;
  pvcReference: string;
  pvcS2: number;
  pvcS1: number;
  plasticPartCode: string;
  plasticPartS2: number;
  plasticPartS1: number;
  showTransferAction?: boolean;
}): Promise<boolean> {
  const Swal = await loadSwal();

  const container = document.createElement('div');
  container.className = 'text-left space-y-3 mt-1';

  const productHeader = document.createElement('div');
  productHeader.className =
    'px-3 py-2 rounded-xl bg-[#FAF9F6] border border-[#7F58AF]/15 flex items-center justify-between gap-2';
  const refSpan = document.createElement('span');
  refSpan.className = 'font-mono text-xs font-extrabold text-[#1E162B]';
  refSpan.textContent = params.productReference;
  const denomSpan = document.createElement('span');
  denomSpan.className = 'text-[11px] font-semibold text-slate-500 truncate';
  denomSpan.textContent = params.productDenomination;
  productHeader.append(refSpan, denomSpan);
  container.appendChild(productHeader);

  const buildRow = (
    label: string,
    code: string,
    s2Qty: number,
    s1Qty: number
  ) => {
    const missing = s2Qty < 1;
    const row = document.createElement('div');
    row.className = `px-3 py-2.5 rounded-xl border flex items-center justify-between gap-3 ${
      missing
        ? 'bg-[#E84D8A]/[0.06] border-[#E84D8A]/30'
        : 'bg-emerald-50/70 border-emerald-200'
    }`;

    const left = document.createElement('div');
    left.className = 'min-w-0';
    const labelEl = document.createElement('div');
    labelEl.className =
      'text-[10px] font-bold uppercase tracking-wider text-slate-500';
    labelEl.textContent = label;
    const codeEl = document.createElement('div');
    codeEl.className =
      'font-mono text-xs font-bold text-[#1E162B] truncate';
    codeEl.textContent = code;
    left.append(labelEl, codeEl);

    const right = document.createElement('div');
    right.className = 'text-right shrink-0';
    const s2El = document.createElement('div');
    s2El.className = `font-mono text-xs font-extrabold tabular-nums ${
      missing ? 'text-[#E84D8A]' : 'text-emerald-700'
    }`;
    s2El.textContent = `${s2Qty} / 1 PCS on S2`;
    const s1El = document.createElement('div');
    s1El.className = 'font-mono text-[11px] text-slate-500 tabular-nums';
    s1El.textContent = `${s1Qty} PCS in S1`;
    right.append(s2El, s1El);

    row.append(left, right);
    return row;
  };

  const list = document.createElement('div');
  list.className = 'space-y-2';
  list.append(
    buildRow('PVC Cover', params.pvcReference, params.pvcS2, params.pvcS1),
    buildRow(
      'Plastic Part',
      params.plasticPartCode,
      params.plasticPartS2,
      params.plasticPartS1
    )
  );
  container.appendChild(list);

  const hint = document.createElement('p');
  hint.className = 'text-xs text-slate-500 text-center pt-0.5';
  hint.textContent =
    'Transfer required materials from S1 Warehouse to S2 Line before producing.';
  container.appendChild(hint);

  const result = await Swal.fire({
    icon: 'warning',
    iconColor: PALETTE.pink,
    title: 'Insufficient S2 Line Stock',
    html: container,
    background: '#FFFFFF',
    color: PALETTE.dark,
    width: '30rem',
    padding: '1.5rem',
    showCancelButton: Boolean(params.showTransferAction),
    confirmButtonText: params.showTransferAction
      ? 'Transfer S1 → S2'
      : 'Understood',
    cancelButtonText: 'Close',
    confirmButtonColor: params.showTransferAction
      ? PALETTE.purple
      : PALETTE.dark,
    cancelButtonColor: '#64748B',
    customClass: MODAL_CUSTOM_CLASS,
  });

  return Boolean(params.showTransferAction && result.isConfirmed);
}

export async function notifyQrBatchGenerated(count: number, reference?: string) {
  const Swal = await loadSwal();
  return Swal.fire({
    icon: 'success',
    iconColor: PALETTE.purple,
    title: `Generated ${count} QR ${count === 1 ? 'Label' : 'Labels'}`,
    text: reference
      ? `${count} unique piece ${count === 1 ? 'label' : 'labels'} created for ${reference}.`
      : `${count} unique piece labels created across catalogue.`,
    confirmButtonText: 'Great',
    confirmButtonColor: PALETTE.purple,
    timer: 2600,
    timerProgressBar: true,
  });
}

export async function confirmVoidQrModal(
  serialNumber: string,
  reference: string
): Promise<boolean> {
  const Swal = await loadSwal();
  const result = await Swal.fire({
    icon: 'warning',
    iconColor: PALETTE.amber,
    title: `Void ${serialNumber}?`,
    text: `This will permanently mark QR label ${serialNumber} (${reference}) as VOID so it cannot be used in production.`,
    showCancelButton: true,
    confirmButtonText: 'Yes, Void QR',
    cancelButtonText: 'Cancel',
    confirmButtonColor: PALETTE.pink,
    cancelButtonColor: PALETTE.purple,
  });
  return Boolean(result.isConfirmed);
}

export async function notifyToastSuccess(title: string, text?: string) {
  const Toast = await getToast();
  return Toast.fire({
    icon: 'success',
    iconColor: PALETTE.purple,
    title,
    text,
  });
}

export async function confirmIncomingQrOverflowPrint(params: {
  labelCount: number;
  singlePageLimit: number;
  pageCount: number;
}): Promise<boolean> {
  const Swal = await loadSwal();
  const result = await Swal.fire({
    icon: 'warning',
    iconColor: PALETTE.amber,
    title: `${params.labelCount} Labels Exceed 1 A4 Page`,
    text: `At exact 30mm x 30mm size, one A4 sheet holds up to ${params.singlePageLimit} labels (4,800 PCS). Labels will NOT be shrunk or omitted — ${params.pageCount} A4 sheets will be generated at 100% size.`,
    showCancelButton: true,
    confirmButtonText: `Generate ${params.pageCount} A4 Sheets`,
    cancelButtonText: 'Cancel',
    confirmButtonColor: PALETTE.purple,
    cancelButtonColor: '#64748B',
  });
  return Boolean(result.isConfirmed);
}
