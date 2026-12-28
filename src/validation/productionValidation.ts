import { CatalogueImportItem } from '../types/index.ts';

export function normalizeReference(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

/**
 * Normalizes a scanned QR token from a keyboard-wedge USB/Bluetooth scanner.
 * Strips invisible control characters (STX/ETX/CR/LF) and trims whitespace.
 */
export function normalizeScannedQrToken(rawQr: string): string {
  if (!rawQr || typeof rawQr !== 'string') return '';
  return rawQr.replace(/[\x00-\x1F\x7F]/g, '').trim().toUpperCase();
}

/**
 * Extracts embedded product reference from a standard POMOS QR token
 * (Format: POMOS|<REFERENCIA>|<SERIAL_NUMBER>) for sub-millisecond frontend preview lookup
 * while backend validation runs concurrently.
 */
export function extractEmbeddedReferenceFromQr(rawQr: string): {
  normalizedToken: string;
  reference: string | null;
  serialNumber: string | null;
} {
  const normalizedToken = normalizeScannedQrToken(rawQr);
  if (!normalizedToken) {
    return { normalizedToken: '', reference: null, serialNumber: null };
  }

  // Standard POMOS QR format: POMOS|A1288900A01001|SN-261108-0001
  if (normalizedToken.startsWith('POMOS|')) {
    const parts = normalizedToken.split('|');
    if (parts.length >= 3 && parts[1] && parts[2]) {
      return {
        normalizedToken,
        reference: normalizeReference(parts[1]),
        serialNumber: parts[2].trim(),
      };
    }
  }

  // Fallback for structured REF:...|SN:... tokens
  if (normalizedToken.includes('REF:')) {
    const segments = normalizedToken.split(/[|;,]+/);
    let ref: string | null = null;
    let sn: string | null = null;
    for (const seg of segments) {
      const [k, v] = seg.split(/[:=]/);
      if (k === 'REF' && v) ref = normalizeReference(v);
      if ((k === 'SN' || k === 'SERIAL') && v) sn = v.trim();
    }
    return { normalizedToken, reference: ref, serialNumber: sn };
  }

  return { normalizedToken, reference: null, serialNumber: null };
}

export function validateQrTokenSyntax(rawQr: string): {
  valid: boolean;
  normalizedToken: string;
  error?: string;
} {
  const normalizedToken = normalizeScannedQrToken(rawQr);
  if (!normalizedToken) {
    return {
      valid: false,
      normalizedToken: '',
      error: 'QR code is empty.',
    };
  }

  if (normalizedToken.length < 4 || normalizedToken.length > 256) {
    return {
      valid: false,
      normalizedToken,
      error: 'Invalid QR code length.',
    };
  }

  if (
    !/[A-Z0-9]/.test(normalizedToken) ||
    /^[?#$!%^&*~`]+$/.test(normalizedToken) ||
    normalizedToken === 'ERROR'
  ) {
    return {
      valid: false,
      normalizedToken,
      error: 'Uninterpretable or corrupted QR code.',
    };
  }

  return {
    valid: true,
    normalizedToken,
  };
}

export function validateCatalogueBatch(items: unknown): {
  valid: boolean;
  normalizedItems?: CatalogueImportItem[];
  error?: string;
} {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      valid: false,
      error: 'Catalogue import list cannot be empty.',
    };
  }

  const seenRefs = new Set<string>();
  const normalizedItems: CatalogueImportItem[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') {
      return {
        valid: false,
        error: `Row ${i + 1}: Invalid product record.`,
      };
    }

    const reference = normalizeReference(String(item.reference || ''));
    const denomination = String(item.denomination || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toUpperCase();
    const color = String(item.color || '')
      .trim()
      .replace(/\s+/g, ' ')
      .toUpperCase();
    const imageUrl = String(item.imageUrl || '').trim();

    if (!reference || !denomination || !color || !imageUrl) {
      return {
        valid: false,
        error: `Row ${i + 1}: Missing required catalogue fields.`,
      };
    }
    if (seenRefs.has(reference)) {
      return {
        valid: false,
        error: `Duplicate reference detected: ${reference}.`,
      };
    }

    seenRefs.add(reference);
    normalizedItems.push({
      reference,
      denomination,
      color,
      imageUrl,
    });
  }

  return { valid: true, normalizedItems };
}
