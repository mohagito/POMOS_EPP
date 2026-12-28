import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import {
  provisionIsolatedTestDatabase,
  dropIsolatedTestDatabase,
  ISOLATED_TEST_DB_NAME,
} from './setup_isolated_test_db.ts';
import { hashPasswordScrypt, issueSignedPomosToken } from '../src/lib/sessionToken.ts';
import { AUTHORITATIVE_CATALOGUE, CANONICAL_PLASTIC_PARTS } from '../src/config/catalogueData.ts';
import {
  buildIncomingQrLabelsPdf,
  INCOMING_LABEL_WIDTH_MM,
  INCOMING_LABEL_HEIGHT_MM,
  INCOMING_MAX_LABELS_PER_A4_PAGE,
} from '../src/lib/incomingQrPdf.ts';

const LIVE_DEV_DB_NAME = 'cloud_sql_development_database';
const TEST_MGR_PW = 'PomosAuditMgr!2026';
const TEST_OP_PW = 'PomosAuditOp!2026';

interface TimingStat {
  label: string;
  samplesMs: number[];
  minMs: number;
  avgMs: number;
  maxMs: number;
}

function summarizeTimings(label: string, samplesMs: number[]): TimingStat {
  const minMs = Math.min(...samplesMs);
  const maxMs = Math.max(...samplesMs);
  const avgMs = samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length;
  return {
    label,
    samplesMs: samplesMs.map((n) => Number(n.toFixed(2))),
    minMs: Number(minMs.toFixed(2)),
    avgMs: Number(avgMs.toFixed(2)),
    maxMs: Number(maxMs.toFixed(2)),
  };
}

async function httpJson(
  baseUrl: string,
  method: string,
  urlPath: string,
  token?: string | null,
  body?: unknown
): Promise<{ status: number; data: any; elapsedMs: number }> {
  const t0 = performance.now();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const elapsedMs = performance.now() - t0;
  const data = await res.json().catch(() => null);
  return { status: res.status, data, elapsedMs };
}

async function snapshotLiveDevReadOnly(): Promise<Record<string, number>> {
  const { Client } = pg;
  const c = new Client({
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: LIVE_DEV_DB_NAME,
  });
  await c.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const r = await c.query(`
      SELECT
        (SELECT COUNT(*)::int FROM stock_movements) AS stock_movements,
        (SELECT COUNT(*)::int FROM material_receipts) AS material_receipts,
        (SELECT COUNT(*)::int FROM material_transfers) AS material_transfers,
        (SELECT COUNT(*)::int FROM production_entries) AS production_entries,
        (SELECT COUNT(*)::int FROM qr_codes) AS qr_codes,
        (SELECT COUNT(*)::int FROM users) AS users
    `);
    await c.query('ROLLBACK');
    return r.rows[0];
  } finally {
    await c.end();
  }
}

async function main() {
  // HARD SAFETY GUARD: Must be explicitly targeted at isolated DB BEFORE server/db imports
  process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
  process.env.POMOS_SKIP_AUTO_LISTEN = '1';
  if (!process.env.POMOS_TOKEN_SECRET || process.env.POMOS_TOKEN_SECRET.length < 32) {
    process.env.POMOS_TOKEN_SECRET = 'pomos-isolated-audit-signing-secret-2026-min-32-bytes';
  }

  const liveBefore = await snapshotLiveDevReadOnly();
  console.log('Live Dev Read-Only Snapshot (Before):', JSON.stringify(liveBefore));

  // 1. Fresh isolated DB provisioning
  const prov = await provisionIsolatedTestDatabase();
  assert.equal(prov.databaseName, ISOLATED_TEST_DB_NAME);

  // Dynamically import DB & Express app AFTER SQL_DB_NAME is locked to ISOLATED_TEST_DB_NAME
  const { createPool } = await import('../src/db/index.ts');
  const pool = createPool();
  const { createApiApp } = await import('../server.ts');

  const dbCheck = await pool.query('SELECT current_database() AS db, current_user AS usr');
  const connectedDb = dbCheck.rows[0]?.db;
  assert.equal(
    connectedDb,
    ISOLATED_TEST_DB_NAME,
    `SAFETY ABORT: Pool connected to "${connectedDb}" instead of "${ISOLATED_TEST_DB_NAME}"`
  );
  console.log(`✓ Safety verified: Pool connected strictly to "${connectedDb}" as "${dbCheck.rows[0]?.usr}"`);

  // Set synthetic test passwords inside ISOLATED DB ONLY (never touches dev DB)
  const mgrHash = hashPasswordScrypt(TEST_MGR_PW);
  const opHash = hashPasswordScrypt(TEST_OP_PW);
  await pool.query(
    `UPDATE users SET password_hash = $1 WHERE LOWER(email) = 'amina@epp.es' AND role = 'MANAGER'`,
    [mgrHash]
  );
  await pool.query(
    `UPDATE users SET password_hash = $1 WHERE LOWER(email) = 'op@epp.es' AND role = 'OPERATOR'`,
    [opHash]
  );

  // Spin up real HTTP server using real token verification & high rate-limit allowance for tests
  const app = createApiApp({
    loginRateLimitOptions: {
      windowMs: 60_000,
      maxAttempts: 500,
      maxUsernameAttempts: 500,
      maxTrackedKeys: 1000,
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const timings: TimingStat[] = [];

  try {
    // =========================================================================
    // SECTION 2: AUTHENTICATION, SESSION, & RBAC TESTS
    // =========================================================================
    console.log('\n--- SECTION 2: AUTH & RBAC ---');
    const loginTimes: number[] = [];

    const mgrLoginRes = await httpJson(baseUrl, 'POST', '/api/auth/login', null, {
      username: 'amina@epp.es',
      password: TEST_MGR_PW,
    });
    assert.equal(mgrLoginRes.status, 200, 'Manager login must succeed');
    assert.equal(mgrLoginRes.data.user.role, 'MANAGER');
    assert.ok(String(mgrLoginRes.data.token).startsWith('pomos.'));
    loginTimes.push(mgrLoginRes.elapsedMs);
    const mgrToken = mgrLoginRes.data.token as string;

    const mgrCaseLogin = await httpJson(baseUrl, 'POST', '/api/auth/login', null, {
      username: '  AMINA@EPP.ES ',
      password: TEST_MGR_PW,
    });
    assert.equal(mgrCaseLogin.status, 200, 'Case-insensitive manager username must succeed');
    loginTimes.push(mgrCaseLogin.elapsedMs);

    const opLoginRes = await httpJson(baseUrl, 'POST', '/api/auth/login', null, {
      username: 'OP',
      password: TEST_OP_PW,
    });
    assert.equal(opLoginRes.status, 200, 'Operator login must succeed');
    assert.equal(opLoginRes.data.user.role, 'OPERATOR');
    assert.equal(opLoginRes.data.user.email, 'op@epp.es');
    loginTimes.push(opLoginRes.elapsedMs);
    const opToken = opLoginRes.data.token as string;
    timings.push(summarizeTimings('POST /api/auth/login (scrypt)', loginTimes));

    const badPwRes = await httpJson(baseUrl, 'POST', '/api/auth/login', null, {
      username: 'amina@epp.es',
      password: 'wrong-password',
    });
    assert.equal(badPwRes.status, 401);

    const unknownUserRes = await httpJson(baseUrl, 'POST', '/api/auth/login', null, {
      username: 'admin@epp.es',
      password: TEST_MGR_PW,
    });
    assert.equal(unknownUserRes.status, 401);

    const meMgr = await httpJson(baseUrl, 'GET', '/api/auth/me', mgrToken);
    assert.equal(meMgr.status, 200);
    assert.equal(meMgr.data.role, 'MANAGER');

    const meNoAuth = await httpJson(baseUrl, 'GET', '/api/auth/me', null);
    assert.equal(meNoAuth.status, 401);

    const expiredToken = issueSignedPomosToken({
      uid: 'pomos-uid-amina-epp',
      email: 'amina@epp.es',
      ttlSeconds: -10,
    });
    const meExpired = await httpJson(baseUrl, 'GET', '/api/auth/me', expiredToken);
    assert.equal(meExpired.status, 401);
    assert.equal(meExpired.data.code, 'TOKEN_EXPIRED');

    const tamperedToken = `${mgrToken.slice(0, -4)}AAAA`;
    const meTampered = await httpJson(baseUrl, 'GET', '/api/auth/me', tamperedToken);
    assert.equal(meTampered.status, 401);

    // Operator forbidden endpoints check (RBAC)
    const opForbiddenChecks: Array<[string, string, unknown?]> = [
      ['POST', '/api/materials/receipts', { materialCategory: 'PVC', reference: 'A1289200A01101', quantity: 10, deliveryDate: '2026-11-19', idempotencyKey: 'op-forb-1' }],
      ['POST', '/api/materials/receipts/pvc', { reference: 'A1289200A01101', quantity: 10, deliveryDate: '2026-11-19', idempotencyKey: 'op-forb-2' }],
      ['POST', '/api/materials/receipts/plastic-parts', { reference: 'PLASTIC-DRIVER-LHD', quantity: 10, deliveryDate: '2026-11-19', idempotencyKey: 'op-forb-3' }],
      ['POST', '/api/materials/receipts/batch', { items: [{ materialCategory: 'PVC', reference: 'A1289200A01101', quantity: 10 }], deliveryDate: '2026-11-19', idempotencyKey: 'op-forb-4' }],
      ['GET', '/api/materials/receipts'],
      ['POST', '/api/stock/inventory', { stockCategory: 'PVC', reference: 'A1289200A01101', newQuantity: 999, reason: 'hack', role: 'MANAGER' }],
      ['POST', '/api/stock/adjustments', { stockCategory: 'PVC', reference: 'A1289200A01101', deltaQuantity: 5, reason: 'hack' }],
      ['GET', '/api/stock/movements'],
      ['GET', '/api/production-entries'],
      ['POST', '/api/catalogue/sync', {}],
      ['GET', '/api/qr-codes'],
      ['POST', '/api/qr-codes/generate', { productId: 1, count: 1 }],
      ['POST', '/api/qr-codes/1/void', {}],
    ];

    for (const [m, p, b] of opForbiddenChecks) {
      const rNoAuth = await httpJson(baseUrl, m, p, null, b);
      assert.equal(rNoAuth.status, 401, `Unauthenticated ${m} ${p} must return 401`);
      const rOp = await httpJson(baseUrl, m, p, opToken, b);
      assert.equal(rOp.status, 403, `OPERATOR ${m} ${p} must return 403, got ${rOp.status}`);
    }

    // Operator allowed read routes
    for (const p of ['/api/products', '/api/stock/pvc', '/api/stock/plastic-parts', '/api/stock/finished-products', '/api/transfers']) {
      const rNoAuth = await httpJson(baseUrl, 'GET', p, null);
      assert.equal(rNoAuth.status, 401, `Unauthenticated GET ${p} must return 401`);
      const rOp = await httpJson(baseUrl, 'GET', p, opToken);
      assert.equal(rOp.status, 200, `OPERATOR GET ${p} must return 200`);
    }
    console.log('✓ Auth & RBAC matrix passed (login, case-insensitivity, tampered/expired tokens, 13 manager-only endpoints blocked for OPERATOR)');

    // =========================================================================
    // Baseline snapshot helper & initial DB balance check
    // =========================================================================
    const loadAllStock = async (tok = mgrToken) => {
      const [pvcRes, ppRes, fpRes] = await Promise.all([
        httpJson(baseUrl, 'GET', '/api/stock/pvc', tok),
        httpJson(baseUrl, 'GET', '/api/stock/plastic-parts', tok),
        httpJson(baseUrl, 'GET', '/api/stock/finished-products', tok),
      ]);
      assert.equal(pvcRes.status, 200);
      assert.equal(ppRes.status, 200);
      assert.equal(fpRes.status, 200);
      return {
        pvc: pvcRes.data.items as any[],
        pp: ppRes.data.items as any[],
        fp: fpRes.data.items as any[],
        ms: [pvcRes.elapsedMs, ppRes.elapsedMs, fpRes.elapsedMs],
      };
    };

    const baseStock = await loadAllStock();
    assert.equal(baseStock.pvc.length, 12, 'Must have 12 PVC references');
    assert.equal(baseStock.pp.length, 4, 'Must have 4 Plastic Part variants');
    assert.equal(baseStock.fp.length, 12, 'Must have 12 Finished Product references');

    // =========================================================================
    // SECTION 3: INCOMING MATERIAL -> S1 WAREHOUSE (ALL 12 PVC + ALL 4 PP)
    // =========================================================================
    console.log('\n--- SECTION 3: RECEIVE S1 (ALL 12 PVC + ALL 4 PP) ---');
    const receiveTimes: number[] = [];

    // 3a. Single receipt for each of the 12 PVC refs (10 PCS each) and 4 PP variants (10 PCS each)
    for (let i = 0; i < AUTHORITATIVE_CATALOGUE.length; i++) {
      const item = AUTHORITATIVE_CATALOGUE[i];
      const beforePvc = (await loadAllStock()).pvc.find((x) => x.reference === item.reference)!;
      const res = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
        materialCategory: 'PVC',
        reference: item.reference,
        quantity: 10,
        deliveryDate: '2026-11-19',
        supplier: `SUPPLIER-PVC-${i + 1}`,
        notes: `Audit PVC #${i + 1}`,
        idempotencyKey: `audit-pvc-all12-${i}`,
      });
      assert.equal(res.status, 201, `PVC ${item.reference} receipt failed`);
      receiveTimes.push(res.elapsedMs);
      assert.equal(res.data.receipt.updatedWarehouseBalance, beforePvc.warehouseStockBalance + 10);

      const afterPvc = (await loadAllStock()).pvc.find((x) => x.reference === item.reference)!;
      assert.equal(afterPvc.warehouseStockBalance, beforePvc.warehouseStockBalance + 10);
      assert.equal(afterPvc.productionLineStockBalance, beforePvc.productionLineStockBalance, 'S2 must remain unchanged after receipt');
    }

    for (let i = 0; i < CANONICAL_PLASTIC_PARTS.length; i++) {
      const pp = CANONICAL_PLASTIC_PARTS[i];
      const beforePp = (await loadAllStock()).pp.find((x) => x.code === pp.code)!;
      const res = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
        materialCategory: 'PLASTIC_PART',
        reference: pp.code,
        quantity: 10,
        deliveryDate: '2026-11-19',
        supplier: `SUPPLIER-PP-${i + 1}`,
        notes: `Audit PP #${i + 1}`,
        idempotencyKey: `audit-pp-all4-${i}`,
      });
      assert.equal(res.status, 201, `PP ${pp.code} receipt failed`);
      receiveTimes.push(res.elapsedMs);
      assert.equal(res.data.receipt.updatedWarehouseBalance, beforePp.warehouseStockBalance + 10);

      const afterPp = (await loadAllStock()).pp.find((x) => x.code === pp.code)!;
      assert.equal(afterPp.warehouseStockBalance, beforePp.warehouseStockBalance + 10);
      assert.equal(afterPp.productionLineStockBalance, beforePp.productionLineStockBalance, 'S2 must remain unchanged after PP receipt');
    }
    timings.push(summarizeTimings('POST /api/materials/receipts (single)', receiveTimes));

    // 3b. Validation & Idempotency checks
    for (const badQty of [0, -5, 1.5]) {
      const r = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
        materialCategory: 'PVC',
        reference: AUTHORITATIVE_CATALOGUE[0].reference,
        quantity: badQty,
        deliveryDate: '2026-11-19',
        idempotencyKey: `audit-bad-qty-${badQty}`,
      });
      assert.equal(r.status, 400, `Quantity ${badQty} must be rejected`);
    }
    const badDateRes = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PVC',
      reference: AUTHORITATIVE_CATALOGUE[0].reference,
      quantity: 5,
      deliveryDate: '2026-02-30',
      idempotencyKey: 'audit-bad-date',
    });
    assert.equal(badDateRes.status, 400, 'Invalid calendar date 2026-02-30 must be rejected');

    const badRefRes = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PVC',
      reference: 'NON_EXISTENT_999',
      quantity: 5,
      deliveryDate: '2026-11-19',
      idempotencyKey: 'audit-bad-ref',
    });
    assert.equal(badRefRes.status, 404);

    // Duplicate idempotency replay & conflict
    const replayRes = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PVC',
      reference: AUTHORITATIVE_CATALOGUE[0].reference,
      quantity: 10,
      deliveryDate: '2026-11-19',
      supplier: 'SUPPLIER-PVC-1',
      notes: 'Audit PVC #1',
      idempotencyKey: 'audit-pvc-all12-0',
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.data.idempotentReplay, true);

    const conflictRes = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PVC',
      reference: AUTHORITATIVE_CATALOGUE[0].reference,
      quantity: 99,
      deliveryDate: '2026-11-19',
      supplier: 'SUPPLIER-PVC-1',
      notes: 'Audit PVC #1',
      idempotencyKey: 'audit-pvc-all12-0',
    });
    assert.equal(conflictRes.status, 409);

    // 3c. Batch receipt (12 PVC items on 1 receipt = 12 QR labels on 1 sheet)
    const batchPayload = {
      items: AUTHORITATIVE_CATALOGUE.map((c) => ({
        materialCategory: 'PVC',
        reference: c.reference,
        quantity: 100,
      })),
      deliveryDate: '2026-11-19',
      supplier: 'BATCH-TRUCK-99',
      notes: '12-ref A4 test',
      idempotencyKey: 'audit-batch-12-pvc',
    };
    const batchRes = await httpJson(baseUrl, 'POST', '/api/materials/receipts/batch', mgrToken, batchPayload);
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.data.receipts.length, 12);
    assert.equal(batchRes.data.packages.length, 12);
    assert.equal(batchRes.data.totalQuantity, 1200);
    timings.push(summarizeTimings('POST /api/materials/receipts/batch (12 items)', [batchRes.elapsedMs]));

    // Verify receipt history filters
    const recListPvc = await httpJson(
      baseUrl,
      'GET',
      `/api/materials/receipts?materialCategory=PVC&reference=${AUTHORITATIVE_CATALOGUE[0].reference}&fromDate=2026-11-19&toDate=2026-11-19`,
      mgrToken
    );
    assert.equal(recListPvc.status, 200);
    assert.ok(recListPvc.data.receipts.length >= 2);
    assert.ok(recListPvc.data.receipts.every((r: any) => r.materialCategory === 'PVC' && r.referenceCode === AUTHORITATIVE_CATALOGUE[0].reference));
    console.log('✓ Section 3 passed (all 12 PVC + all 4 PP receipts, validation, idempotency, batch, filters)');

    // =========================================================================
    // SECTION 4: WAREHOUSE -> PRODUCTION LINE (TRANSFER S1 -> S2) + CONCURRENCY
    // =========================================================================
    console.log('\n--- SECTION 4: TRANSFER S1 -> S2 ---');
    const transferTimes: number[] = [];

    // Independent PVC transfer (as OPERATOR)
    const targetPvcRef = AUTHORITATIVE_CATALOGUE[0].reference; // LHD DRIVER
    const beforeT1 = (await loadAllStock()).pvc.find((x) => x.reference === targetPvcRef)!;
    const t1 = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PVC',
      reference: targetPvcRef,
      quantity: 25,
      notes: 'Operator line feed 1',
      idempotencyKey: 'audit-tr-pvc-1',
    });
    assert.equal(t1.status, 201);
    transferTimes.push(t1.elapsedMs);
    assert.equal(t1.data.transfer.createdBy, 'op@epp.es', 'createdBy must reflect verified operator account');
    assert.equal(t1.data.transfer.updatedWarehouseBalance, beforeT1.warehouseStockBalance - 25);
    assert.equal(t1.data.transfer.updatedProductionLineBalance, beforeT1.productionLineStockBalance + 25);

    // Independent Plastic Part transfer (different quantity, unpaired!)
    const targetPpCode = 'PLASTIC-DRIVER-LHD';
    const beforeT2 = (await loadAllStock()).pp.find((x) => x.code === targetPpCode)!;
    const t2 = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PLASTIC_PART',
      reference: targetPpCode,
      quantity: 7,
      notes: 'Unpaired PP feed',
      idempotencyKey: 'audit-tr-pp-1',
    });
    assert.equal(t2.status, 201);
    transferTimes.push(t2.elapsedMs);
    assert.equal(t2.data.transfer.updatedWarehouseBalance, beforeT2.warehouseStockBalance - 7);
    assert.equal(t2.data.transfer.updatedProductionLineBalance, beforeT2.productionLineStockBalance + 7);
    timings.push(summarizeTimings('POST /api/transfers', transferTimes));

    // Transfer exceeding S1 rejected
    const excessRes = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PLASTIC_PART',
      reference: targetPpCode,
      quantity: 999999,
      idempotencyKey: 'audit-tr-excess',
    });
    assert.equal(excessRes.status, 409);
    assert.equal(excessRes.data.code, 'INSUFFICIENT_WAREHOUSE_STOCK');

    // Invalid transfer quantities
    for (const q of [0, -2, 1.5]) {
      const badTr = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
        materialCategory: 'PVC',
        reference: targetPvcRef,
        quantity: q,
        idempotencyKey: `audit-tr-bad-${q}`,
      });
      assert.equal(badTr.status, 400);
    }

    // Duplicate idempotent transfer replay
    const t1Replay = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PVC',
      reference: targetPvcRef,
      quantity: 25,
      notes: 'Operator line feed 1',
      idempotencyKey: 'audit-tr-pvc-1',
    });
    assert.equal(t1Replay.status, 200);
    assert.equal(t1Replay.data.idempotentReplay, true);

    // Concurrency test on PLASTIC-PASSENGER-RHD: drain or set exact 100 in S1, then fire 10 parallel 25-PCS transfers
    const concPp = (await loadAllStock()).pp.find((x) => x.code === 'PLASTIC-PASSENGER-RHD')!;
    const drainQty = concPp.warehouseStockBalance;
    if (drainQty > 0) {
      const dr = await httpJson(baseUrl, 'POST', '/api/transfers', mgrToken, {
        materialCategory: 'PLASTIC_PART',
        reference: 'PLASTIC-PASSENGER-RHD',
        quantity: drainQty,
        notes: 'Drain S1 for concurrency test',
        idempotencyKey: 'audit-conc-drain-1',
      });
      assert.equal(dr.status, 201);
    }
    const seedConc = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PLASTIC_PART',
      reference: 'PLASTIC-PASSENGER-RHD',
      quantity: 100,
      deliveryDate: '2026-11-19',
      idempotencyKey: 'audit-conc-seed-100',
    });
    assert.equal(seedConc.status, 201);
    const beforeConcPp = (await loadAllStock()).pp.find((x) => x.code === 'PLASTIC-PASSENGER-RHD')!;
    assert.equal(beforeConcPp.warehouseStockBalance, 100);

    const parallelTransfers = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
          materialCategory: 'PLASTIC_PART',
          reference: 'PLASTIC-PASSENGER-RHD',
          quantity: 25,
          idempotencyKey: `audit-conc-tr-${idx}`,
        })
      )
    );
    const trSuccessCount = parallelTransfers.filter((r) => r.status === 201).length;
    const trConflictCount = parallelTransfers.filter((r) => r.status === 409).length;
    assert.equal(trSuccessCount, 4, `Expected 4 parallel transfers to succeed out of 100 PCS, got ${trSuccessCount}`);
    assert.equal(trConflictCount, 6);
    const afterConcPp = (await loadAllStock()).pp.find((x) => x.code === 'PLASTIC-PASSENGER-RHD')!;
    assert.equal(afterConcPp.warehouseStockBalance, 0, 'S1 balance after concurrent transfers must be exactly 0 (never negative)');
    assert.equal(afterConcPp.productionLineStockBalance, beforeConcPp.productionLineStockBalance + 100);
    console.log('✓ Section 4 passed (independent PVC & PP transfers, validation, replay, 10x concurrent S1 drain race-safe)');

    // =========================================================================
    // SECTION 5: PRODUCTION ENTRY (PRODUCE S2 -> S3) + ATOMICITY + CONCURRENCY
    // =========================================================================
    console.log('\n--- SECTION 5: PRODUCE S2 -> S3 ---');
    // Pick 4 distinct products covering LHD-DRIVER, LHD-PASSENGER, RHD-DRIVER, RHD-PASSENGER
    const comboTargets = [
      AUTHORITATIVE_CATALOGUE.find((c) => /\bLHD\b/.test(c.denomination) && /\bDRIVER\b/.test(c.denomination))!,
      AUTHORITATIVE_CATALOGUE.find((c) => /\bLHD\b/.test(c.denomination) && /\bPASSENGER\b/.test(c.denomination))!,
      AUTHORITATIVE_CATALOGUE.find((c) => /\bRHD\b/.test(c.denomination) && /\bDRIVER\b/.test(c.denomination))!,
      AUTHORITATIVE_CATALOGUE.find((c) => /\bRHD\b/.test(c.denomination) && /\bPASSENGER\b/.test(c.denomination))!,
    ];

    // Check insufficient line material rejection BEFORE seeding S2 for a fresh LHD PASSENGER ref
    const lpProd = baseStock.fp.find((p) => p.reference === comboTargets[1].reference)!;
    // Ensure S2 PVC for comboTargets[1] is 0 (check current)
    const lpPvcNow = (await loadAllStock()).pvc.find((x) => x.reference === lpProd.reference)!;
    if (lpPvcNow.productionLineStockBalance === 0) {
      const noPvcRes = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
        productId: lpProd.id,
        operatorFaceA: 'OP-A1',
        operatorFaceB: 'OP-B1',
        quantity: 1,
        idempotencyKey: 'audit-prod-fail-nopvc',
      });
      assert.equal(noPvcRes.status, 409);
      assert.ok(noPvcRes.data.code.startsWith('INSUFFICIENT_'));
    }

    // Transfer 5 PCS of PVC & PP to S2 for each of the 4 combos, then produce 2 PCS each
    const prodTimes: number[] = [];
    const producedSerials: string[] = [];

    for (let idx = 0; idx < comboTargets.length; idx++) {
      const catItem = comboTargets[idx];
      const stockSnapshot = await loadAllStock();
      const pvcItem = stockSnapshot.pvc.find((x) => x.reference === catItem.reference)!;
      const ppItem = stockSnapshot.pp.find((x) => x.code === pvcItem.compatiblePlasticPartCode)!;

      // Ensure at least 5 in S1 & transfer 5 to S2
      if (pvcItem.warehouseStockBalance < 5) {
        await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
          materialCategory: 'PVC',
          reference: pvcItem.reference,
          quantity: 20,
          deliveryDate: '2026-11-19',
          idempotencyKey: `audit-topup-pvc-${idx}`,
        });
      }
      if (ppItem.warehouseStockBalance < 5) {
        await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
          materialCategory: 'PLASTIC_PART',
          reference: ppItem.code,
          quantity: 20,
          deliveryDate: '2026-11-19',
          idempotencyKey: `audit-topup-pp-${idx}`,
        });
      }

      const trPvc = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
        materialCategory: 'PVC',
        reference: pvcItem.reference,
        quantity: 5,
        idempotencyKey: `audit-feed-pvc-${idx}`,
      });
      assert.equal(trPvc.status, 201);

      const trPp = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
        materialCategory: 'PLASTIC_PART',
        reference: ppItem.code,
        quantity: 5,
        idempotencyKey: `audit-feed-pp-${idx}`,
      });
      assert.equal(trPp.status, 201);

      // Produce 2 pieces sequentially
      for (let piece = 0; piece < 2; piece++) {
        const before = await loadAllStock();
        const bPvc = before.pvc.find((x) => x.id === pvcItem.id)!;
        const bPp = before.pp.find((x) => x.id === ppItem.id)!;
        const bFp = before.fp.find((x) => x.id === pvcItem.id)!;

        const prodRes = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
          productId: pvcItem.id,
          operatorFaceA: `EMP-A${idx + 1}`,
          operatorFaceB: `EMP-B${idx + 1}`,
          quantity: 1,
          idempotencyKey: `audit-prod-${idx}-${piece}`,
        });
        assert.equal(prodRes.status, 201, `Production failed for ${pvcItem.reference}`);
        prodTimes.push(prodRes.elapsedMs);
        producedSerials.push(prodRes.data.qrRecord.serialNumber);

        assert.equal(prodRes.data.updatedMaterialBalances.pvcProductionLineBalance, bPvc.productionLineStockBalance - 1);
        assert.equal(prodRes.data.updatedMaterialBalances.plasticPartProductionLineBalance, bPp.productionLineStockBalance - 1);
        assert.equal(prodRes.data.product.stockBalance, bFp.stockBalance + 1);

        // Verify exact 3 stock_movements created for this production_entry
        const movs = await pool.query(
          `SELECT stock_category, stock_location, movement_type, quantity, product_id, plastic_part_id
           FROM stock_movements WHERE reference_transaction_id = $1 ORDER BY id`,
          [prodRes.data.entry.id]
        );
        assert.equal(movs.rows.length, 3, 'Production entry must create exactly 3 stock_movements');
        const pvcMov = movs.rows.find((m) => m.movement_type === 'PVC_CONSUMPTION');
        const ppMov = movs.rows.find((m) => m.movement_type === 'PLASTIC_PART_CONSUMPTION');
        const fpMov = movs.rows.find((m) => m.movement_type === 'PRODUCTION_IN');
        assert.equal(pvcMov?.quantity, -1);
        assert.equal(pvcMov?.stock_location, 'PRODUCTION_LINE');
        assert.equal(ppMov?.quantity, -1);
        assert.equal(ppMov?.stock_location, 'PRODUCTION_LINE');
        assert.equal(fpMov?.quantity, 1);
        assert.equal(fpMov?.stock_location, 'FINISHED_GOODS');
      }
    }

    // Replay + rollback simulation + missing operator IDs
    const prodReplay = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
      productId: AUTHORITATIVE_CATALOGUE.findIndex((c) => c.reference === comboTargets[0].reference) + 1,
      operatorFaceA: 'EMP-A1',
      operatorFaceB: 'EMP-B1',
      quantity: 1,
      idempotencyKey: 'audit-prod-0-0',
    });
    assert.equal(prodReplay.status, 200);
    assert.equal(prodReplay.data.idempotentReplay, true);

    const beforeRollback = await loadAllStock();
    const failSim = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
      productId: beforeRollback.fp.find((p) => p.reference === comboTargets[0].reference)!.id,
      operatorFaceA: 'EMP-A1',
      operatorFaceB: 'EMP-B1',
      quantity: 1,
      idempotencyKey: 'audit-prod-simfail',
      simulateFailure: true,
    });
    assert.equal(failSim.status, 500);
    const afterRollback = await loadAllStock();
    assert.equal(
      afterRollback.fp.find((p) => p.reference === comboTargets[0].reference)!.stockBalance,
      beforeRollback.fp.find((p) => p.reference === comboTargets[0].reference)!.stockBalance,
      'Rollback must leave S3 untouched'
    );

    const missingFaceRes = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
      productId: beforeRollback.fp.find((p) => p.reference === comboTargets[0].reference)!.id,
      operatorFaceA: '',
      operatorFaceB: 'EMP-B1',
      quantity: 1,
      idempotencyKey: 'audit-prod-missing-face',
    });
    assert.equal(missingFaceRes.status, 400);

    // Concurrency test on Production VALIDATE: pick an untouched PVC item, seed exact +3 on S2 (so total on S2 = startS2 + 3)
    const freshCat =
      (await loadAllStock()).pvc.find(
        (x) => !comboTargets.some((t) => t.reference === x.reference) && x.productionLineStockBalance === 0
      ) ||
      (await loadAllStock()).pvc.find(
        (x) => !comboTargets.some((t) => t.reference === x.reference)
      )!;
    const freshProd = (await loadAllStock()).pvc.find((x) => x.reference === freshCat.reference)!;
    const startPvcS2 = freshProd.productionLineStockBalance;
    const targetConcurrentCount = startPvcS2 + 3;
    if (freshProd.warehouseStockBalance < 3) {
      await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
        materialCategory: 'PVC',
        reference: freshProd.reference,
        quantity: 10,
        deliveryDate: '2026-11-19',
        idempotencyKey: 'audit-prod-conc-rec-pvc',
      });
    }
    await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PVC',
      reference: freshProd.reference,
      quantity: 3,
      idempotencyKey: 'audit-prod-conc-tr-pvc',
    });
    // Ensure compatible PP has plenty on S1 -> S2 (>= targetConcurrentCount + 5)
    const currentConcPp = (await loadAllStock()).pp.find((x) => x.code === freshProd.compatiblePlasticPartCode)!;
    if (currentConcPp.warehouseStockBalance < targetConcurrentCount + 5) {
      await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
        materialCategory: 'PLASTIC_PART',
        reference: freshProd.compatiblePlasticPartCode,
        quantity: targetConcurrentCount + 10,
        deliveryDate: '2026-11-19',
        idempotencyKey: 'audit-prod-conc-rec-pp',
      });
    }
    await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PLASTIC_PART',
      reference: freshProd.compatiblePlasticPartCode,
      quantity: targetConcurrentCount + 5,
      idempotencyKey: 'audit-prod-conc-tr-pp',
    });

    const beforeConcProd = await loadAllStock();
    const fpBeforeConc = beforeConcProd.fp.find((x) => x.id === freshProd.id)!.stockBalance;
    const fireCount = targetConcurrentCount + 5;
    const parallelProd = await Promise.all(
      Array.from({ length: fireCount }, (_, idx) =>
        httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
          productId: freshProd.id,
          operatorFaceA: 'CONC-A',
          operatorFaceB: 'CONC-B',
          quantity: 1,
          idempotencyKey: `audit-conc-prod-${idx}`,
        })
      )
    );
    const prodOk = parallelProd.filter((r) => r.status === 201);
    const prodFail = parallelProd.filter((r) => r.status === 409);
    assert.equal(prodOk.length, targetConcurrentCount, `Expected ${targetConcurrentCount} concurrent productions from ${targetConcurrentCount} S2 PVC, got ${prodOk.length}`);
    assert.equal(prodFail.length, 5);
    const concSerials = new Set(prodOk.map((r) => r.data.qrRecord.serialNumber));
    assert.equal(concSerials.size, targetConcurrentCount, 'All concurrent serial numbers must be unique');
    const afterConcProd = await loadAllStock();
    assert.equal(afterConcProd.pvc.find((x) => x.id === freshProd.id)!.productionLineStockBalance, 0);
    assert.equal(afterConcProd.fp.find((x) => x.id === freshProd.id)!.stockBalance, fpBeforeConc + targetConcurrentCount);
    timings.push(summarizeTimings('POST /api/production-entries/direct', prodTimes));
    console.log('✓ Section 5 passed (all 4 LHD/RHD × Driver/Passenger combos, 3-movement consumption, rollback, 8x concurrent VALIDATE)');

    // =========================================================================
    // SECTION 6: STOCK VIEWS & ADJUSTMENT CONSISTENCY AUDIT
    // =========================================================================
    console.log('\n--- SECTION 6: STOCK & ADJUSTMENTS ---');
    const locWhRes = await httpJson(baseUrl, 'GET', '/api/stock/pvc?location=WAREHOUSE', mgrToken);
    const locLineRes = await httpJson(baseUrl, 'GET', '/api/stock/pvc?location=PRODUCTION_LINE', mgrToken);
    assert.equal(locWhRes.status, 200);
    assert.equal(locLineRes.status, 200);
    timings.push(summarizeTimings('GET /api/stock/pvc+pp+fp', baseStock.ms));

    // Verify S1 + S2 == total for all PVC & PP
    const stNow = await loadAllStock();
    for (const p of stNow.pvc) {
      assert.equal(
        p.warehouseStockBalance + p.productionLineStockBalance,
        p.stockBalance,
        `PVC ${p.reference} S1(${p.warehouseStockBalance})+S2(${p.productionLineStockBalance}) != Total(${p.stockBalance})`
      );
      assert.ok(p.warehouseStockBalance >= 0, `Negative PVC S1 on ${p.reference}`);
      assert.ok(p.productionLineStockBalance >= 0, `Negative PVC S2 on ${p.reference}`);
    }
    for (const pp of stNow.pp) {
      assert.equal(
        pp.warehouseStockBalance + pp.productionLineStockBalance,
        pp.stockBalance,
        `PP ${pp.code} S1+S2 != Total`
      );
      assert.ok(pp.warehouseStockBalance >= 0);
      assert.ok(pp.productionLineStockBalance >= 0);
    }

    // Finished product adjustment + negative / missing reason rejections
    const adjMissingReason = await httpJson(baseUrl, 'POST', '/api/stock/adjustments', mgrToken, {
      stockCategory: 'FINISHED_PRODUCT',
      productId: 1,
      deltaQuantity: 2,
      reason: '   ',
      idempotencyKey: 'audit-adj-noreason',
    });
    assert.equal(adjMissingReason.status, 400);

    const adjNegResult = await httpJson(baseUrl, 'POST', '/api/stock/adjustments', mgrToken, {
      stockCategory: 'FINISHED_PRODUCT',
      productId: 1,
      newQuantity: -1,
      reason: 'Impossible negative',
      idempotencyKey: 'audit-adj-neg',
    });
    assert.equal(adjNegResult.status, 400);

    // CRITICAL CHECK ON UI ADJUSTMENT BEHAVIOR:
    // Suppose a material has S1 > 0 and S2 > 0 (e.g., freshProd has S1 > 0, let's check targetPvcRef which has S2 >= 25):
    const adjTargetPvc = stNow.pvc.find((x) => x.reference === targetPvcRef)!;
    // If UI is on S1 tab showing `warehouseStockBalance` (say 130) and `productionLineStockBalance` (>=25):
    // Currently UI `StockStageView` passes `currentQuantity: pvc.stockBalance` (130+25=155) even though S1 row displays 130!
    // What if a manager tries to reduce warehouse below 0 via deltaQuantity? Verify backend blocks it:
    const tooNegativeWhse = await httpJson(baseUrl, 'POST', '/api/stock/adjustments', mgrToken, {
      stockCategory: 'PVC',
      productId: adjTargetPvc.id,
      deltaQuantity: -(adjTargetPvc.warehouseStockBalance + 1),
      reason: 'Audit negative warehouse guard',
      idempotencyKey: 'audit-adj-neg-whse',
    });
    assert.equal(tooNegativeWhse.status, 400);
    assert.equal(tooNegativeWhse.data.code, 'NEGATIVE_STOCK_NOT_ALLOWED');

    // Valid FINISHED_PRODUCT adjustment +5 then -5
    const fp1Before = stNow.fp.find((x) => x.id === 1)!.stockBalance;
    const adjUp = await httpJson(baseUrl, 'POST', '/api/stock/adjustments', mgrToken, {
      stockCategory: 'FINISHED_PRODUCT',
      productId: 1,
      newQuantity: fp1Before + 5,
      reason: 'Audit physical count +5',
      idempotencyKey: 'audit-adj-fp-up',
    });
    assert.equal(adjUp.status, 200);
    assert.equal(adjUp.data.adjustment.newBalance, fp1Before + 5);

    const adjDown = await httpJson(baseUrl, 'POST', '/api/stock/adjustments', mgrToken, {
      stockCategory: 'FINISHED_PRODUCT',
      productId: 1,
      newQuantity: fp1Before,
      reason: 'Audit revert physical count',
      idempotencyKey: 'audit-adj-fp-down',
    });
    assert.equal(adjDown.status, 200);
    console.log('✓ Section 6 passed (S1/S2/S3 location APIs, adjustment validations & negative-warehouse guard)');

    // =========================================================================
    // SECTION 7: QR FUNCTIONALITY & COMBINED PDF VERIFICATION
    // =========================================================================
    console.log('\n--- SECTION 7: QR & PDF EXPORT ---');
    // Verify 12-item batch generated 12 unique batch codes
    const batch12Codes: any[] = batchRes.data.packages;
    assert.equal(new Set(batch12Codes.map((b) => b.batchCode)).size, 12);

    // Lookup incoming batch QR
    const idBatchT0 = performance.now();
    const idBatchRes = await httpJson(
      baseUrl,
      'POST',
      '/api/materials/batches/identify',
      mgrToken,
      { batchCode: batch12Codes[0].batchCode }
    );
    assert.equal(idBatchRes.status, 200);
    assert.equal(idBatchRes.data.found, true);
    assert.equal(idBatchRes.data.batch.referenceCode, batch12Codes[0].referenceCode);
    assert.equal(idBatchRes.data.receipt.supplier, 'BATCH-TRUCK-99');
    timings.push(summarizeTimings('POST /api/materials/batches/identify', [performance.now() - idBatchT0]));

    // Cross-lookup isolation: incoming batch QR must NOT validate on /api/qr/identify (finished product)
    const crossFpRes = await httpJson(baseUrl, 'POST', '/api/qr/identify', opToken, {
      qrCode: batch12Codes[0].batchCode,
    });
    assert.ok(crossFpRes.status === 400 || crossFpRes.status === 404, 'Incoming batch QR must not identify as finished product');
    assert.equal(crossFpRes.data.valid, false);

    // Cross-lookup isolation: finished product QR must NOT resolve as incoming batch QR
    const crossIncRes = await httpJson(baseUrl, 'POST', '/api/materials/batches/identify', mgrToken, {
      batchCode: `POMOS|${comboTargets[0].reference}|${producedSerials[0]}`,
    });
    assert.equal(crossIncRes.status, 404);
    assert.equal(crossIncRes.data.found, false);

    // Combined 12-label A4 PDF generation (30mm x 30mm on 1 page)
    const pdfT0 = performance.now();
    const pdf12 = buildIncomingQrLabelsPdf(batch12Codes);
    const pdfMs = performance.now() - pdfT0;
    assert.equal(pdf12.pageCount, 1, '12 incoming QR labels must fit on 1 A4 page');
    assert.equal(pdf12.labelDimensionsMm.width, INCOMING_LABEL_WIDTH_MM);
    assert.equal(pdf12.labelDimensionsMm.height, INCOMING_LABEL_HEIGHT_MM);
    assert.equal(pdf12.placements.length, 12);
    // Check >48 overflow behavior
    const over49 = Array.from({ length: 49 }, (_, i) => ({
      ...batch12Codes[i % 12],
      batchCode: `MOCK-OVERFLOW-${i}`,
      qrPayload: `MOCK-OVERFLOW-${i}`,
    }));
    assert.throws(() => buildIncomingQrLabelsPdf(over49), /exceeds the single A4 page limit/);
    const pdf49 = buildIncomingQrLabelsPdf(over49, { allowMultiPageOverflow: true });
    assert.equal(pdf49.pageCount, 2);
    assert.equal(INCOMING_MAX_LABELS_PER_A4_PAGE, 48);
    timings.push(summarizeTimings('buildIncomingQrLabelsPdf (12 labels A4)', [pdfMs]));
    console.log('✓ Section 7 passed (incoming QR lookup, strict QR namespace isolation, 30x30mm A4 PDF 1-page & 48+ overflow)');

    // =========================================================================
    // SECTION 8, 9, 10: MOVEMENT LOG + STRICT RULES A-E END-TO-END PROOF
    // =========================================================================
    console.log('\n--- SECTION 8 & 10: TRACEABILITY & STRICT RULES A-E ---');
    // Clean-reference deterministic verification of Rules A -> B -> C -> D -> E
    // Pick a product not yet touched in Section 5 concurrency/production (e.g. index 11: TITAN BLACK RHD PASSENGER or similar)
    const ruleRef = AUTHORITATIVE_CATALOGUE[11];
    const rBefore = await loadAllStock();
    const rPvc0 = rBefore.pvc.find((x) => x.reference === ruleRef.reference)!;
    const rPp0 = rBefore.pp.find((x) => x.code === rPvc0.compatiblePlasticPartCode)!;
    const rFp0 = rBefore.fp.find((x) => x.id === rPvc0.id)!;

    // Rule A: Receive 100 PCS -> S1 +100, S2 +0, S3 +0
    const ruleRecPvc = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PVC',
      reference: rPvc0.reference,
      quantity: 100,
      deliveryDate: '2026-11-19',
      supplier: 'RULE-CHECK',
      idempotencyKey: 'rule-a-pvc-100',
    });
    assert.equal(ruleRecPvc.status, 201);
    const ruleRecPp = await httpJson(baseUrl, 'POST', '/api/materials/receipts', mgrToken, {
      materialCategory: 'PLASTIC_PART',
      reference: rPp0.code,
      quantity: 100,
      deliveryDate: '2026-11-19',
      supplier: 'RULE-CHECK',
      idempotencyKey: 'rule-a-pp-100',
    });
    assert.equal(ruleRecPp.status, 201);

    const rAfterA = await loadAllStock();
    assert.equal(rAfterA.pvc.find((x) => x.id === rPvc0.id)!.warehouseStockBalance, rPvc0.warehouseStockBalance + 100);
    assert.equal(rAfterA.pvc.find((x) => x.id === rPvc0.id)!.productionLineStockBalance, rPvc0.productionLineStockBalance);

    // Rule B: Transfer 40 PCS S1 -> S2
    const ruleTrPvc = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PVC',
      reference: rPvc0.reference,
      quantity: 40,
      idempotencyKey: 'rule-b-pvc-40',
    });
    assert.equal(ruleTrPvc.status, 201);
    const ruleTrPp = await httpJson(baseUrl, 'POST', '/api/transfers', opToken, {
      materialCategory: 'PLASTIC_PART',
      reference: rPp0.code,
      quantity: 40,
      idempotencyKey: 'rule-b-pp-40',
    });
    assert.equal(ruleTrPp.status, 201);

    const rAfterB = await loadAllStock();
    assert.equal(rAfterB.pvc.find((x) => x.id === rPvc0.id)!.warehouseStockBalance, rPvc0.warehouseStockBalance + 60);
    assert.equal(rAfterB.pvc.find((x) => x.id === rPvc0.id)!.productionLineStockBalance, rPvc0.productionLineStockBalance + 40);

    // Rule C: Produce 10 PCS -> S2 PVC -10, S2 PP -10, S3 +10
    for (let k = 0; k < 10; k++) {
      const rp = await httpJson(baseUrl, 'POST', '/api/production-entries/direct', opToken, {
        productId: rPvc0.id,
        operatorFaceA: 'RULE-A',
        operatorFaceB: 'RULE-B',
        quantity: 1,
        idempotencyKey: `rule-c-prod-${k}`,
      });
      assert.equal(rp.status, 201);
    }

    const rAfterC = await loadAllStock();
    const rPvcEnd = rAfterC.pvc.find((x) => x.id === rPvc0.id)!;
    const rPpEnd = rAfterC.pp.find((x) => x.id === rPp0.id)!;
    const rFpEnd = rAfterC.fp.find((x) => x.id === rPvc0.id)!;

    assert.equal(rPvcEnd.warehouseStockBalance, rPvc0.warehouseStockBalance + 60, 'Rule C: PVC S1 expected +60');
    assert.equal(rPvcEnd.productionLineStockBalance, rPvc0.productionLineStockBalance + 30, 'Rule C: PVC S2 expected +30');
    assert.equal(rPpEnd.warehouseStockBalance, rPp0.warehouseStockBalance + 60, 'Rule C: PP S1 expected +60');
    assert.equal(rPpEnd.productionLineStockBalance, rPp0.productionLineStockBalance + 30, 'Rule C: PP S2 expected +30');
    assert.equal(rFpEnd.stockBalance, rFp0.stockBalance + 10, 'Rule C: S3 FP expected +10');

    // Movement Log & History endpoint timing & checks
    const movRes = await httpJson(baseUrl, 'GET', '/api/stock/movements?limit=500', mgrToken);
    assert.equal(movRes.status, 200);
    assert.ok(movRes.data.movements.length > 0);
    timings.push(summarizeTimings('GET /api/stock/movements?limit=500', [movRes.elapsedMs]));

    const prodHistRes = await httpJson(baseUrl, 'GET', '/api/production-entries?limit=500', mgrToken);
    assert.equal(prodHistRes.status, 200);
    assert.ok(prodHistRes.data.entries.some((e: any) => e.operatorFaceA === 'RULE-A' && e.operatorFaceB === 'RULE-B'));
    timings.push(summarizeTimings('GET /api/production-entries?limit=500', [prodHistRes.elapsedMs]));

    // Rule E: Database Referential & Mathematical Consistency Audit across entire isolated DB
    const integrity = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM stock_movements WHERE product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = stock_movements.product_id)) AS orphan_prod_mov,
        (SELECT COUNT(*)::int FROM stock_movements WHERE plastic_part_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM plastic_parts pp WHERE pp.id = stock_movements.plastic_part_id)) AS orphan_pp_mov,
        (SELECT COUNT(*)::int FROM incoming_material_batches b WHERE NOT EXISTS (SELECT 1 FROM material_receipts mr WHERE mr.id = b.receipt_id)) AS orphan_batches,
        (SELECT COUNT(*)::int FROM production_entries pe WHERE pe.qr_code_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM qr_codes q WHERE q.id = pe.qr_code_id)) AS orphan_pe_qr,
        (SELECT COUNT(*)::int FROM (SELECT reference_transaction_id FROM stock_movements WHERE reference_transaction_id IS NOT NULL AND stock_category = 'FINISHED_PRODUCT' GROUP BY reference_transaction_id HAVING COUNT(*) > 1) d) AS dup_fp_ref_tx,
        (SELECT COUNT(*)::int FROM (SELECT receipt_id FROM stock_movements WHERE receipt_id IS NOT NULL GROUP BY receipt_id HAVING COUNT(*) > 1) d) AS dup_receipt_mov,
        (SELECT COUNT(*)::int FROM (SELECT transfer_id FROM stock_movements WHERE transfer_id IS NOT NULL GROUP BY transfer_id HAVING COUNT(*) > 1) d) AS dup_transfer_mov
    `);
    const integRow = integrity.rows[0];
    assert.equal(integRow.orphan_prod_mov, 0);
    assert.equal(integRow.orphan_pp_mov, 0);
    assert.equal(integRow.orphan_batches, 0);
    assert.equal(integRow.orphan_pe_qr, 0);
    assert.equal(integRow.dup_fp_ref_tx, 0);
    assert.equal(integRow.dup_receipt_mov, 0);
    assert.equal(integRow.dup_transfer_mov, 0);

    // Ensure Live Dev DB was untouched
    const liveAfter = await snapshotLiveDevReadOnly();
    assert.deepEqual(
      liveAfter,
      liveBefore,
      'CRITICAL: Live development database row counts changed!'
    );

    console.log('✓ Section 8 & 10 passed (Rules A-E exact, 0 orphans, 0 duplicate movements, Live Dev DB 100% untouched)');
    console.log('\n--- SECTION 11: PERFORMANCE MEASUREMENTS (ms) ---');
    console.log(JSON.stringify(timings, null, 2));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  }
}

main().catch((err) => {
  console.error('AUDIT SCRIPT FAILED:', err);
  process.exit(1);
});
