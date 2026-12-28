import assert from 'node:assert/strict';
import http from 'node:http';
import * as dotenv from 'dotenv';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.ts';
import {
  setDefaultTestExecutor,
  splitQuantityIntoPackageSizes,
} from '../src/db/repository.ts';
import {
  provisionIsolatedTestDatabase,
  dropIsolatedTestDatabase,
  ISOLATED_TEST_DB_NAME,
} from './setup_isolated_test_db.ts';
import { createApiApp } from '../server.ts';
import {
  buildIncomingQrLabelsPdf,
  INCOMING_MAX_LABELS_PER_A4_PAGE,
} from '../src/lib/incomingQrPdf.ts';
import type { TokenVerifier } from '../src/middleware/auth.ts';

dotenv.config();

const { Pool } = pg;

async function apiJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  token: string,
  body?: unknown
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function main() {
  console.log('1. Provisioning isolated test DB:', ISOLATED_TEST_DB_NAME);
  await provisionIsolatedTestDatabase();

  const pool = new Pool({
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: ISOLATED_TEST_DB_NAME,
    max: 5,
  });

  const testDb = drizzle(pool, { schema });
  setDefaultTestExecutor(testDb as any);

  const usersResult = await pool.query(
    `SELECT id, uid, email, role FROM users ORDER BY id ASC`
  );
  const seededManager = usersResult.rows.find((r) => r.role === 'MANAGER');
  const seededOperator = usersResult.rows.find((r) => r.role === 'OPERATOR');
  assert.ok(seededManager, 'Seeded MANAGER user must exist in test DB');
  assert.ok(seededOperator, 'Seeded OPERATOR user must exist in test DB');

  const verifier: TokenVerifier = async (token: string) => {
    if (token === 'mgr-token') {
      return {
        uid: seededManager.uid,
        email: seededManager.email,
      } as any;
    }
    if (token === 'op-token') {
      return {
        uid: seededOperator.uid,
        email: seededOperator.email,
      } as any;
    }
    throw new Error('Unauthorized');
  };

  const app = createApiApp({
    customVerifier: verifier,
    skipSecretValidation: true,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Test pure package split rules
    assert.deepEqual(splitQuantityIntoPackageSizes(100), [100]);
    assert.deepEqual(splitQuantityIntoPackageSizes(200), [100, 100]);
    assert.deepEqual(splitQuantityIntoPackageSizes(250), [100, 100, 50]);
    assert.deepEqual(splitQuantityIntoPackageSizes(350), [100, 100, 100, 50]);
    console.log('✓ Pure package split rule checks passed (100→1, 200→2, 250→3, 350→4)');

    // 1. Register 100 PCS PVC receipt
    const r100 = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'mgr-token', {
      materialCategory: 'PVC',
      reference: 'A1289200A01101',
      quantity: 100,
      deliveryDate: '2026-11-17',
      supplier: 'SUPPLIER A',
      idempotencyKey: 'test-qr-100-pvc',
    });
    assert.equal(r100.status, 201);
    assert.equal(r100.data.receipt.packages.length, 1);
    assert.equal(r100.data.receipt.packages[0].packageQuantity, 100);
    assert.equal(r100.data.receipt.packages[0].referenceCode, 'A1289200A01101');
    console.log('✓ 100 PCS receipt generated 1 package QR:', r100.data.receipt.packages[0].batchCode);

    // 2. Register 250 PCS PVC receipt for SAME reference on different date
    const r250 = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'mgr-token', {
      materialCategory: 'PVC',
      reference: 'A1289200A01101',
      quantity: 250,
      deliveryDate: '2026-11-18',
      supplier: 'SUPPLIER B',
      notes: 'Truck #9',
      idempotencyKey: 'test-qr-250-pvc',
    });
    assert.equal(r250.status, 201);
    assert.equal(r250.data.receipt.packages.length, 3);
    assert.deepEqual(
      r250.data.receipt.packages.map((p: any) => p.packageQuantity),
      [100, 100, 50]
    );
    const allCodes = new Set<string>([
      ...r100.data.receipt.packages.map((p: any) => p.batchCode),
      ...r250.data.receipt.packages.map((p: any) => p.batchCode),
    ]);
    assert.equal(allCodes.size, 4, 'All generated batch QR codes across receipts must be unique');
    console.log('✓ 250 PCS same-reference receipt generated 3 distinct package QRs [100,100,50]');

    // 3. Register 350 PCS PLASTIC_PART receipt
    const r350 = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'mgr-token', {
      materialCategory: 'PLASTIC_PART',
      reference: 'PLASTIC-PASSENGER-LHD',
      quantity: 350,
      deliveryDate: '2026-11-19',
      supplier: 'MOLDER X',
      idempotencyKey: 'test-qr-350-pp',
    });
    assert.equal(r350.status, 201);
    assert.equal(r350.data.receipt.packages.length, 4);
    assert.deepEqual(
      r350.data.receipt.packages.map((p: any) => p.packageQuantity),
      [100, 100, 100, 50]
    );
    console.log('✓ 350 PCS Plastic Part receipt generated 4 package QRs [100,100,100,50]');

    // 4. Idempotent retry must NOT duplicate batches or stock movements
    const r250Retry = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'mgr-token', {
      materialCategory: 'PVC',
      reference: 'A1289200A01101',
      quantity: 250,
      deliveryDate: '2026-11-18',
      supplier: 'SUPPLIER B',
      notes: 'Truck #9',
      idempotencyKey: 'test-qr-250-pvc',
    });
    assert.equal(r250Retry.status, 200);
    assert.equal(r250Retry.data.idempotentReplay, true);
    assert.deepEqual(
      r250Retry.data.receipt.packages.map((p: any) => p.batchCode),
      r250.data.receipt.packages.map((p: any) => p.batchCode)
    );

    const dbCountCheck = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM incoming_material_batches WHERE receipt_id = $1`,
      [r250.data.receipt.id]
    );
    assert.equal(dbCountCheck.rows[0].cnt, 3);
    console.log('✓ Idempotent retry preserved exact 3 packages with zero duplicates');

    // 5. Failed receipt does NOT create batches
    const preFailBatchCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM incoming_material_batches`
    );
    const badRefRes = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'mgr-token', {
      materialCategory: 'PVC',
      reference: 'INVALID_REF_999',
      quantity: 200,
      deliveryDate: '2026-11-19',
      idempotencyKey: 'test-fail-ref',
    });
    assert.equal(badRefRes.status, 404);

    const badRoleRes = await apiJson(baseUrl, 'POST', '/api/materials/receipts', 'op-token', {
      materialCategory: 'PVC',
      reference: 'A1289200A01101',
      quantity: 100,
      deliveryDate: '2026-11-19',
      idempotencyKey: 'test-fail-role',
    });
    assert.equal(badRoleRes.status, 403);

    const postFailBatchCount = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM incoming_material_batches`
    );
    assert.equal(postFailBatchCount.rows[0].cnt, preFailBatchCount.rows[0].cnt);
    console.log('✓ Failed/unauthorized receipts created 0 batch labels');

    // 6. Verify GET /api/materials/receipts includes packages per receipt
    const listRes = await apiJson(baseUrl, 'GET', '/api/materials/receipts', 'mgr-token');
    assert.equal(listRes.status, 200);
    const listed250 = listRes.data.receipts.find(
      (r: any) => r.id === r250.data.receipt.id
    );
    assert.ok(listed250, 'Created receipt must appear in history');
    assert.equal(listed250.packages.length, 3);
    console.log('✓ GET /api/materials/receipts attaches generated packages for reprinting');

    // 7. Transfer stock S1 -> S2 and test incoming QR resolution
    const trfRes = await apiJson(baseUrl, 'POST', '/api/transfers', 'op-token', {
      materialCategory: 'PVC',
      reference: 'A1289200A01101',
      quantity: 60,
      notes: 'Line 1 feed',
      idempotencyKey: 'test-trf-60',
    });
    assert.equal(trfRes.status, 201);

    const targetBatchCode = r250.data.receipt.packages[1].batchCode;
    const lookupPost = await apiJson(
      baseUrl,
      'POST',
      '/api/materials/batches/identify',
      'op-token',
      { batchCode: targetBatchCode }
    );
    assert.equal(lookupPost.status, 200);
    assert.equal(lookupPost.data.found, true);
    assert.equal(lookupPost.data.batch.batchCode, targetBatchCode);
    assert.equal(lookupPost.data.batch.packageIndex, 2);
    assert.equal(lookupPost.data.batch.totalPackages, 3);
    assert.equal(lookupPost.data.batch.packageQuantity, 100);
    assert.equal(lookupPost.data.receipt.id, r250.data.receipt.id);
    assert.equal(lookupPost.data.receipt.supplier, 'SUPPLIER B');
    assert.ok(lookupPost.data.transfers.length >= 1, 'Should include transfer S1->S2 history');

    const lookupGet = await apiJson(
      baseUrl,
      'GET',
      `/api/materials/batches/${encodeURIComponent(targetBatchCode)}`,
      'mgr-token'
    );
    assert.equal(lookupGet.status, 200);
    assert.equal(lookupGet.data.batch.batchCode, targetBatchCode);

    const missingGet = await apiJson(
      baseUrl,
      'GET',
      '/api/materials/batches/INC-000000-0000-01-NONE',
      'op-token'
    );
    assert.equal(missingGet.status, 404);
    console.log('✓ Incoming batch QR resolution returns full receipt, stock S1/S2, and transfer traceability');

    // 8. PDF Generation verification (30mm x 30mm exact, single A4 page, overflow guard)
    const pdf250 = buildIncomingQrLabelsPdf(r250.data.receipt.packages);
    assert.equal(pdf250.pageCount, 1);
    assert.equal(pdf250.labelCount, 3);
    assert.equal(pdf250.labelDimensionsMm.width, 30);
    assert.equal(pdf250.labelDimensionsMm.height, 30);
    for (const p of pdf250.placements) {
      assert.equal(p.page, 1);
      assert.equal(p.width, 30);
      assert.equal(p.height, 30);
      assert.ok(p.x >= 0 && p.x + p.width <= 210);
      assert.ok(p.y >= 0 && p.y + p.height <= 297);
    }
    const pdfBytes = pdf250.doc.output('arraybuffer');
    const pdfHeader = new TextDecoder().decode(new Uint8Array(pdfBytes).slice(0, 5));
    assert.equal(pdfHeader, '%PDF-');

    const batches48 = Array.from({ length: INCOMING_MAX_LABELS_PER_A4_PAGE }, (_, i) => ({
      ...r250.data.receipt.packages[0],
      id: 100 + i,
      packageIndex: i + 1,
      totalPackages: INCOMING_MAX_LABELS_PER_A4_PAGE,
      batchCode: `INC-261118-0099-${String(i + 1).padStart(2, '0')}-AA11`,
      qrPayload: `INC-261118-0099-${String(i + 1).padStart(2, '0')}-AA11`,
    }));
    const pdf48 = buildIncomingQrLabelsPdf(batches48);
    assert.equal(pdf48.pageCount, 1);
    assert.equal(pdf48.labelCount, 48);
    for (const p of pdf48.placements) {
      assert.equal(p.page, 1);
      assert.ok(p.x + 30 <= 210);
      assert.ok(p.y + 30 <= 297);
    }

    const batches49 = [
      ...batches48,
      {
        ...batches48[0],
        id: 149,
        packageIndex: 49,
        totalPackages: 49,
        batchCode: 'INC-261118-0099-49-BB22',
        qrPayload: 'INC-261118-0099-49-BB22',
      },
    ];
    assert.throws(
      () => buildIncomingQrLabelsPdf(batches49),
      /exceeds the single A4 page limit/i
    );
    const pdf49Confirmed = buildIncomingQrLabelsPdf(batches49, {
      allowMultiPageOverflow: true,
    });
    assert.equal(pdf49Confirmed.pageCount, 2);
    assert.equal(pdf49Confirmed.labelCount, 49);
    assert.equal(pdf49Confirmed.placements[48].width, 30);
    assert.equal(pdf49Confirmed.placements[48].height, 30);
    console.log('✓ PDF verified: exact 30x30mm grid, 1 A4 page up to 48 labels, explicit warning above 48');

    // 9. Multi-item batch receipt (12 PVC references -> 12 QR labels on ONE A4 page)
    const allPvcStockRes = await apiJson(baseUrl, 'GET', '/api/stock/pvc', 'mgr-token');
    assert.equal(allPvcStockRes.status, 200);
    const pvcItems = allPvcStockRes.data.items;
    assert.equal(pvcItems.length, 12);

    const batchPayload = {
      items: pvcItems.map((p: any) => ({
        materialCategory: 'PVC',
        productId: p.id,
        reference: p.reference,
        quantity: 100,
      })),
      deliveryDate: '2026-11-20',
      supplier: 'ALL-12-TRUCK',
      notes: 'Full truck all 12 PVCs',
      idempotencyKey: 'test-batch-12-pvc',
    };

    const batchRes = await apiJson(
      baseUrl,
      'POST',
      '/api/materials/receipts/batch',
      'mgr-token',
      batchPayload
    );
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.data.receipts.length, 12);
    assert.equal(batchRes.data.packages.length, 12);
    assert.equal(batchRes.data.totalQuantity, 1200);
    assert.equal(
      new Set(batchRes.data.packages.map((p: any) => p.batchCode)).size,
      12
    );
    assert.equal(
      new Set(batchRes.data.packages.map((p: any) => p.referenceCode)).size,
      12
    );

    const batchReplay = await apiJson(
      baseUrl,
      'POST',
      '/api/materials/receipts/batch',
      'mgr-token',
      batchPayload
    );
    assert.equal(batchReplay.status, 200);
    assert.equal(batchReplay.data.idempotentReplay, true);
    assert.deepEqual(
      batchReplay.data.packages.map((p: any) => p.batchCode),
      batchRes.data.packages.map((p: any) => p.batchCode)
    );

    // Atomic rollback if any line item fails in a batch
    const preFailBatchRows = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM material_receipts`
    );
    const badBatchRes = await apiJson(
      baseUrl,
      'POST',
      '/api/materials/receipts/batch',
      'mgr-token',
      {
        items: [
          {
            materialCategory: 'PVC',
            productId: pvcItems[0].id,
            reference: pvcItems[0].reference,
            quantity: 100,
          },
          {
            materialCategory: 'PVC',
            reference: 'NON_EXISTENT_REF',
            quantity: 100,
          },
        ],
        deliveryDate: '2026-11-20',
        idempotencyKey: 'test-batch-rollback',
      }
    );
    assert.equal(badBatchRes.status, 404);
    const postFailBatchRows = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM material_receipts`
    );
    assert.equal(postFailBatchRows.rows[0].cnt, preFailBatchRows.rows[0].cnt);

    const pdf12 = buildIncomingQrLabelsPdf(batchRes.data.packages);
    assert.equal(pdf12.pageCount, 1);
    assert.equal(pdf12.labelCount, 12);
    for (const p of pdf12.placements) {
      assert.equal(p.page, 1);
      assert.equal(p.width, 30);
      assert.equal(p.height, 30);
    }
    console.log('✓ Multi-item batch verified: 12 PVC receipts -> 12 distinct 30x30mm QRs on 1 A4 sheet (atomic + idempotent)');

    console.log('\nALL INCOMING MATERIAL QR LABEL TESTS PASSED!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setDefaultTestExecutor(null);
    await pool.end();
    await dropIsolatedTestDatabase();
    console.log('Cleaned up isolated test DB:', ISOLATED_TEST_DB_NAME);
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
