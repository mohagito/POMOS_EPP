import {
  ApproveQrProductionRequest,
  ApproveQrProductionResponse,
  DirectProductionResult,
  ProductionEntryRecord,
  QrIdentificationResponse,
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

export async function identifyQrCode(
  qrCode: string,
  token?: string | null
): Promise<QrIdentificationResponse> {
  const res = await fetch('/api/qr/identify', {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify({ qrCode }),
  });
  const data = await res.json();
  return data;
}

export async function approveQrProduction(
  payload: ApproveQrProductionRequest,
  token?: string | null
): Promise<ApproveQrProductionResponse> {
  const res = await fetch('/api/production-entries', {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(
      data.error || 'Production approval failed. Stock was not updated.'
    ) as Error & { code?: string; status?: number };
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function recordDirectProduction(
  payload: {
    productId: number;
    operatorFaceA: string;
    operatorFaceB: string;
    quantity?: number;
    idempotencyKey?: string;
  },
  token?: string | null
): Promise<DirectProductionResult> {
  const res = await fetch('/api/production-entries/direct', {
    method: 'POST',
    headers: buildHeaders(token),
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(
      data.error || 'Failed to record production entry.'
    ) as Error & { code?: string; status?: number };
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function fetchRecentProductionHistory(
  limit = 50,
  token?: string | null
): Promise<ProductionEntryRecord[]> {
  const res = await fetch(`/api/production-entries?limit=${limit}`, {
    method: 'GET',
    headers: buildHeaders(token),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load movement history.');
  }
  return data.entries;
}
