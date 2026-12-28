export const INCOMING_LABEL_WIDTH_MM = 30;
export const INCOMING_LABEL_HEIGHT_MM = 30;
export const INCOMING_A4_WIDTH_MM = 210;
export const INCOMING_A4_HEIGHT_MM = 297;
export const INCOMING_A4_COLS = 6;
export const INCOMING_A4_ROWS = 8;
export const INCOMING_MAX_LABELS_PER_A4_PAGE =
  INCOMING_A4_COLS * INCOMING_A4_ROWS; // 48 labels (up to 4,800 PCS)

export function formatIsoDateDdMmYyyy(isoDate: string): string {
  const clean = String(isoDate || '').trim().slice(0, 10);
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return clean;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function calculatePackageCountPreview(quantity: number): number[] {
  if (!Number.isInteger(quantity) || quantity <= 0) return [];
  const sizes: number[] = [];
  let remaining = quantity;
  while (remaining > 0) {
    const pkg = Math.min(100, remaining);
    sizes.push(pkg);
    remaining -= pkg;
  }
  return sizes;
}
