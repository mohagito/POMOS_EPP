import {
  GenerateQrBatchRequest,
  GenerateQrBatchResponse,
  QrCodeRecord,
} from '../types/index.ts';

function buildHeaders(token?: string | null): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchQrCodes(
  params?: { productId?: number; status?: string; limit?: number },
  token?: string | null
): Promise<QrCodeRecord[]> {
  const search = new URLSearchParams();
  if (params?.productId) search.set('productId', String(params.productId));
  if (params?.status) search.set('status', params.status);
  if (params?.limit) search.set('limit', String(params.limit));

  const query = search.toString();
  const res = await fetch(`/api/qr-codes${query ? `?${query}` : ''}`, {
    method: 'GET',
    headers: buildHeaders(token),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load QR codes.');
  }
  return data.qrCodes;
}

export async function generateQrCodeBatch(
  payload: GenerateQrBatchRequest,
  token?: string | null
): Promise<GenerateQrBatchResponse> {
  const res = await fetch('/api/qr-codes/generate', {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to generate QR codes.');
  }
  return data;
}

export async function voidQrCode(
  qrId: number,
  token?: string | null
): Promise<QrCodeRecord> {
  const res = await fetch(`/api/qr-codes/${qrId}/void`, {
    method: 'POST',
    headers: buildHeaders(token),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to void QR code.');
  }
  return data.qrRecord;
}
