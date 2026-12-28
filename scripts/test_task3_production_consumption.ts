import * as dotenv from 'dotenv';
import { sql } from 'drizzle-orm';
import { ISOLATED_TEST_DB_NAME } from './setup_isolated_test_db.ts';

dotenv.config();

process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
process.env.POMOS_SKIP_AUTO_LISTEN = '1';
if (!process.env.POMOS_TOKEN_SECRET) {
  process.env.POMOS_TOKEN_SECRET = 'pomos_task3_isolated_test_secret_2026';
}

interface TestResult {
  name: string;
  passed: boolean;
  details: string;
}

async function main() {
  if (process.env.SQL_DB_NAME !== ISOLATED_TEST_DB_NAME) {
    throw new Error(
      `SAFETY ABORT: SQL_DB_NAME must be "${ISOLATED_TEST_DB_NAME}".`
    );
  }

  const { db } = await import('../src/db/index.ts');
  const { createApiApp } = await import('../server.ts');
  const { issueSignedPomosToken } = await import('../src/lib/sessionToken.ts');
  const {
    setDefaultTestExecutor,
    ensureCatalogueInitialized,
    parseProductDriveAndSide,
    getStockMovementHistory,
    getRecentProductionEntries,
  } = await import('../src/db/repository.ts');
  const { getUsers } = await import('../src/db/users.ts');

  const dbCheck = await db.execute(sql`SELECT current_database() AS db`);
  const dbName = (((dbCheck as any).rows ?? dbCheck) as any[])[0]?.db;
  if (dbName !== ISOLATED_TEST_DB_NAME) {
    throw new Error(
      `SAFETY ABORT: Connected to "${dbName}" instead of "${ISOLATED_TEST_DB_NAME}".`
    );
  }

  await ensureCatalogueInitialized();
  const users = await getUsers();
  const manager = users.find((u) => u.role === 'MANAGER');
  const operator = users.find((u) => u.role === 'OPERATOR');
  if (!manager || !operator) {
    throw new Error('Missing provisioned MANAGER/OPERATOR users in test DB.');
  }

  const managerToken = issueSignedPomosToken({
    uid: manager.uid,
    email: manager.email,
  });
  const operatorToken = issueSignedPomosToken({
    uid: operator.uid,
    email: operator.email,
  });

  const app = createApiApp();
  const server = await new Promise<import('http').Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function api(
    method: string,
    path: string,
    token?: string | null,
    body?: any
  ) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  const results: TestResult[] = [];

  try {
    // Part A: Rolled-back transactional verification across API & repository
    await db.transaction(async (tx) => {
      setDefaultTestExecutor(tx);

      // 1. Auth & deterministic mapping verification across all 12 products & 4 plastic parts
      const unauthProd = await api('POST', '/api/production-entries/direct', null, {
        productId: 1,
        operatorFaceA: 'OP1',
        operatorFaceB: 'OP2',
        idempotencyKey: 't3_unauth_01',
      });
      const pvcListRes = await api('GET', '/api/stock/pvc', managerToken);
      const ppListRes = await api('GET', '/api/stock/plastic-parts', managerToken);
      const fpListRes = await api('GET', '/api/stock/finished-products', managerToken);

      const pvcItems = pvcListRes.data.items ?? [];
      const ppItems = ppListRes.data.items ?? [];
      const fpItems = fpListRes.data.items ?? [];
      const ppCodeSet = new Set(ppItems.map((pp: any) => pp.code));
      const allMappingsValid =
        pvcItems.length === 12 &&
        ppItems.length === 4 &&
        fpItems.length === 12 &&
        fpItems.every((fp: any) => {
          const m = parseProductDriveAndSide(fp.denomination);
          return ppCodeSet.has(m.compatiblePlasticPartCode);
        });

      results.push({
        name: '1. Auth check (401) + all 12 products map cleanly to 4 Plastic Parts',
        passed: unauthProd.status === 401 && allMappingsValid,
        details: `unauthStatus=${unauthProd.status}, pvcCount=${pvcItems.length}, ppCount=${ppItems.length}, fpCount=${fpItems.length}`,
      });

      // Helper to read current counts of tables we care about
      const getTableCounts = async () => {
        const res = await tx.execute(sql`
          SELECT
            (SELECT COUNT(*)::int FROM qr_codes) AS qr_cnt,
            (SELECT COUNT(*)::int FROM production_entries) AS pe_cnt,
            (SELECT COUNT(*)::int FROM stock_movements) AS sm_cnt
        `);
        return (((res as any).rows ?? res) as any[])[0];
      };

      // Pick Product 1 (LHD DRIVER COSMIC BLUE -> PLASTIC-DRIVER-LHD) and Product 7 (RHD PASSENGER -> PLASTIC-PASSENGER-RHD)
      const p1 = fpItems.find((p: any) => p.id === 1)!;
      const ppLhdDriver = ppItems.find(
        (pp: any) => pp.code === 'PLASTIC-DRIVER-LHD'
      )!;

      // 2. Reject when BOTH PVC & Plastic Part are 0 on PRODUCTION_LINE (even after seeding only WAREHOUSE stock!)
      const rPvc1 = await api('POST', '/api/materials/receipts', managerToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 10,
        deliveryDate: '2026-11-17',
        supplier: 'SUP-PVC',
        idempotencyKey: 't3_rcpt_pvc1',
      });
      const rPp1 = await api('POST', '/api/materials/receipts', managerToken, {
        materialCategory: 'PLASTIC_PART',
        plasticPartId: ppLhdDriver.id,
        quantity: 10,
        deliveryDate: '2026-11-17',
        supplier: 'SUP-PP',
        idempotencyKey: 't3_rcpt_pp1',
      });

      const countsBeforeBothMissing = await getTableCounts();
      const rejectBothRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: '101',
          operatorFaceB: '102',
          quantity: 1,
          idempotencyKey: 't3_reject_both_missing',
        }
      );
      const countsAfterBothMissing = await getTableCounts();

      results.push({
        name: '2. Reject production when BOTH materials are only in WAREHOUSE (0 on PRODUCTION_LINE)',
        passed:
          rPvc1.status === 201 &&
          rPp1.status === 201 &&
          rejectBothRes.status === 409 &&
          rejectBothRes.data.code === 'INSUFFICIENT_PRODUCTION_LINE_MATERIALS' &&
          String(rejectBothRes.data.error).includes(p1.reference) &&
          String(rejectBothRes.data.error).includes(ppLhdDriver.code) &&
          countsBeforeBothMissing.qr_cnt === countsAfterBothMissing.qr_cnt &&
          countsBeforeBothMissing.pe_cnt === countsAfterBothMissing.pe_cnt &&
          countsBeforeBothMissing.sm_cnt === countsAfterBothMissing.sm_cnt,
        details: `status=${rejectBothRes.status}, code=${rejectBothRes.data.code}`,
      });

      // 3. Transfer Plastic Part to PRODUCTION_LINE, keep PVC at 0 on line -> must reject PVC without consuming Plastic Part
      const trPp = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PLASTIC_PART',
        plasticPartId: ppLhdDriver.id,
        quantity: 6,
        idempotencyKey: 't3_tr_pp1',
      });
      const rejectPvcOnly = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: '101',
          operatorFaceB: '102',
          quantity: 1,
          idempotencyKey: 't3_reject_pvc_only',
        }
      );
      const countsAfterPvcReject = await getTableCounts();
      const ppAfterPvcRejectRes = await api(
        'GET',
        '/api/stock/plastic-parts',
        operatorToken
      );
      const ppAfterPvcReject = (ppAfterPvcRejectRes.data.items ?? []).find(
        (pp: any) => pp.id === ppLhdDriver.id
      );

      results.push({
        name: '3. Reject when PVC is missing on PRODUCTION_LINE without consuming Plastic Part or creating QR',
        passed:
          trPp.status === 201 &&
          rejectPvcOnly.status === 409 &&
          rejectPvcOnly.data.code === 'INSUFFICIENT_LINE_PVC_STOCK' &&
          String(rejectPvcOnly.data.error).includes(p1.reference) &&
          String(rejectPvcOnly.data.error).includes('0 PCS') &&
          ppAfterPvcReject.productionLineStockBalance === 6 &&
          countsAfterPvcReject.qr_cnt === countsBeforeBothMissing.qr_cnt &&
          countsAfterPvcReject.pe_cnt === countsBeforeBothMissing.pe_cnt,
        details: `status=${rejectPvcOnly.status}, code=${rejectPvcOnly.data.code}, ppLineAfter=${ppAfterPvcReject?.productionLineStockBalance}`,
      });

      // 4. Successful qty=1 AND qty=3 production entries: consume PRODUCTION_LINE PVC + Plastic Part, add FINISHED_GOODS, leave WAREHOUSE untouched
      const trPvc = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 5,
        idempotencyKey: 't3_tr_pvc1',
      });

      const fpStart = p1.stockBalance;
      const prodOneRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: 'OPA',
          operatorFaceB: 'OPB',
          quantity: 1,
          idempotencyKey: 't3_prod_one_01',
        }
      );
      const prodThreeRes = await api(
        'POST',
        '/api/production-entries/direct',
        managerToken,
        {
          productId: 1,
          operatorFaceA: 'OPC',
          operatorFaceB: 'OPD',
          quantity: 3,
          idempotencyKey: 't3_prod_three_01',
        }
      );

      const pvcAfterProdRes = await api('GET', '/api/stock/pvc', operatorToken);
      const ppAfterProdRes = await api('GET', '/api/stock/plastic-parts', operatorToken);
      const fpAfterProdRes = await api('GET', '/api/stock/finished-products', operatorToken);
      const pvc1After = (pvcAfterProdRes.data.items ?? []).find(
        (i: any) => i.id === 1
      );
      const pp1After = (ppAfterProdRes.data.items ?? []).find(
        (i: any) => i.id === ppLhdDriver.id
      );
      const fp1After = (fpAfterProdRes.data.items ?? []).find(
        (i: any) => i.id === 1
      );

      // Total PVC received was 10 (5 whse + 5 line), consumed 4 on line => line=1, whse=5, total=6
      // Total PP received was 10 (4 whse + 6 line), consumed 4 on line => line=2, whse=4, total=6
      // Total FP gained +4
      const invOk =
        trPvc.status === 201 &&
        prodOneRes.status === 201 &&
        prodThreeRes.status === 201 &&
        prodOneRes.data.qrRecord?.status === 'USED' &&
        prodOneRes.data.qrRecord?.serialNumber === 'SN-01-015' &&
        prodThreeRes.data.qrRecord?.serialNumber === 'SN-01-016' &&
        prodOneRes.data.updatedMaterialBalances?.pvcWarehouseBalance === 5 &&
        prodOneRes.data.updatedMaterialBalances?.pvcProductionLineBalance === 4 &&
        pvc1After.productionLineStockBalance === 1 &&
        pvc1After.warehouseStockBalance === 5 &&
        pvc1After.stockBalance === 6 &&
        pp1After.productionLineStockBalance === 2 &&
        pp1After.warehouseStockBalance === 4 &&
        pp1After.stockBalance === 6 &&
        fp1After.stockBalance === fpStart + 4;

      results.push({
        name: '4. Qty=1 & Qty=N production consume exact PVC & Plastic Part from PRODUCTION_LINE, add FINISHED_GOODS, preserve WAREHOUSE & QR serials',
        passed: invOk,
        details: `status1=${prodOneRes.status}(${prodOneRes.data?.error ?? prodOneRes.data?.qrRecord?.serialNumber}), status3=${prodThreeRes.status}(${prodThreeRes.data?.error ?? prodThreeRes.data?.qrRecord?.serialNumber}), pvc=(line:${pvc1After?.productionLineStockBalance},whse:${pvc1After?.warehouseStockBalance},tot:${pvc1After?.stockBalance}), pp=(line:${pp1After?.productionLineStockBalance},whse:${pp1After?.warehouseStockBalance},tot:${pp1After?.stockBalance}), fpDelta=${fp1After?.stockBalance - fpStart}`,
      });

      // 5. Reject when Plastic Part is insufficient for requested N (line has PVC=1, PP=2; test with another product or transfer 2 PVC so PVC=3 > qty=3 while PP=2 < qty=3!)
      await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 2,
        idempotencyKey: 't3_tr_pvc_extra',
      });
      // Now PVC line = 3, PP line = 2. Request qty = 3 -> PVC OK, PP insufficient!
      const countsBeforePpFail = await getTableCounts();
      const rejectPpRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: 'OPA',
          operatorFaceB: 'OPB',
          quantity: 3,
          idempotencyKey: 't3_reject_pp_insufficient',
        }
      );
      const countsAfterPpFail = await getTableCounts();
      const pvcCheckAfterPpFail = (
        await api('GET', '/api/stock/pvc', operatorToken)
      ).data.items.find((i: any) => i.id === 1);

      results.push({
        name: '5. Reject when Plastic Part is insufficient on PRODUCTION_LINE without consuming PVC or creating QR',
        passed:
          rejectPpRes.status === 409 &&
          rejectPpRes.data.code === 'INSUFFICIENT_LINE_PLASTIC_PART_STOCK' &&
          String(rejectPpRes.data.error).includes(ppLhdDriver.code) &&
          pvcCheckAfterPpFail.productionLineStockBalance === 3 &&
          countsBeforePpFail.qr_cnt === countsAfterPpFail.qr_cnt &&
          countsBeforePpFail.pe_cnt === countsAfterPpFail.pe_cnt,
        details: `status=${rejectPpRes.status}, code=${rejectPpRes.data.code}, pvcLinePreserved=${pvcCheckAfterPpFail?.productionLineStockBalance}`,
      });

      // 6. Verify Traceability (`getRecentProductionEntries` = 1 row per entry) and Movement Log (`getStockMovementHistory` = 3 linked rows)
      const prodOneEntryId = prodOneRes.data?.entry?.id ?? -1;
      const recentEntries = await getRecentProductionEntries(10, tx);
      const entryOneMatches = recentEntries.filter(
        (e) => e.id === prodOneEntryId
      );
      const historyAll = await getStockMovementHistory({ limit: 200 }, tx);
      const linkedToProdOne = historyAll.filter(
        (m) => m.referenceTransactionId === prodOneEntryId
      );
      const linkedTypes = new Set(linkedToProdOne.map((m) => m.movementType));
      const linkedPvc = linkedToProdOne.find(
        (m) => m.movementType === 'PVC_CONSUMPTION'
      );
      const linkedPp = linkedToProdOne.find(
        (m) => m.movementType === 'PLASTIC_PART_CONSUMPTION'
      );
      const linkedFp = linkedToProdOne.find(
        (m) => m.movementType === 'PRODUCTION_IN'
      );

      results.push({
        name: '6. Traceability shows 1 row per production entry & Movement History links all 3 movements',
        passed:
          entryOneMatches.length === 1 &&
          linkedToProdOne.length === 3 &&
          linkedTypes.has('PVC_CONSUMPTION') &&
          linkedTypes.has('PLASTIC_PART_CONSUMPTION') &&
          linkedTypes.has('PRODUCTION_IN') &&
          linkedPvc?.quantity === -1 &&
          linkedPvc?.stockLocation === 'PRODUCTION_LINE' &&
          linkedPp?.quantity === -1 &&
          linkedPp?.stockLocation === 'PRODUCTION_LINE' &&
          linkedFp?.quantity === 1 &&
          linkedFp?.stockLocation === 'FINISHED_GOODS' &&
          linkedPvc?.createdBy === operator.email,
        details: `traceRows=${entryOneMatches.length}, linkedMovements=${linkedToProdOne.length}, types=${Array.from(linkedTypes).join(',')}`,
      });

      // 7. Idempotency replay (identical key & payload returns 200 idempotentReplay=true without extra consumption) + conflict (409)
      const countsBeforeReplay = await getTableCounts();
      const replayRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: 'OPA',
          operatorFaceB: 'OPB',
          quantity: 1,
          idempotencyKey: 't3_prod_one_01',
        }
      );
      const conflictRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: 'OTHER',
          operatorFaceB: 'OPB',
          quantity: 1,
          idempotencyKey: 't3_prod_one_01',
        }
      );
      const countsAfterReplay = await getTableCounts();

      results.push({
        name: '7. Idempotency replay returns 200 without duplicate stock consumption; mismatched payload rejects 409',
        passed:
          replayRes.status === 200 &&
          replayRes.data.idempotentReplay === true &&
          replayRes.data.qrRecord?.serialNumber === 'SN-01-015' &&
          conflictRes.status === 409 &&
          conflictRes.data.code === 'DUPLICATE_IDEMPOTENCY_KEY' &&
          countsBeforeReplay.qr_cnt === countsAfterReplay.qr_cnt &&
          countsBeforeReplay.pe_cnt === countsAfterReplay.pe_cnt &&
          countsBeforeReplay.sm_cnt === countsAfterReplay.sm_cnt,
        details: `replayStatus=${replayRes.status}, replayFlag=${replayRes.data.idempotentReplay}, conflictStatus=${conflictRes.status}`,
      });

      // 8. Simulated mid-transaction failure rolls back qr_codes, production_entries, and partial stock_movements atomically
      const countsBeforeSimFail = await getTableCounts();
      const simFailRes = await api(
        'POST',
        '/api/production-entries/direct',
        operatorToken,
        {
          productId: 1,
          operatorFaceA: 'OPA',
          operatorFaceB: 'OPB',
          quantity: 1,
          idempotencyKey: 't3_sim_fail_01',
          simulateFailure: true,
        }
      );
      const countsAfterSimFail = await getTableCounts();
      const pvcAfterSimFail = (
        await api('GET', '/api/stock/pvc', operatorToken)
      ).data.items.find((i: any) => i.id === 1);

      results.push({
        name: '8. Mid-transaction failure rolls back QR, production entry, and all 3 stock movements atomically',
        passed:
          simFailRes.status === 500 &&
          simFailRes.data.code === 'SIMULATED_PRODUCTION_FAILURE' &&
          pvcAfterSimFail.productionLineStockBalance === 3 &&
          countsBeforeSimFail.qr_cnt === countsAfterSimFail.qr_cnt &&
          countsBeforeSimFail.pe_cnt === countsAfterSimFail.pe_cnt &&
          countsBeforeSimFail.sm_cnt === countsAfterSimFail.sm_cnt,
        details: `status=${simFailRes.status}, code=${simFailRes.data.code}, countsUnchanged=${countsBeforeSimFail.sm_cnt === countsAfterSimFail.sm_cnt}`,
      });

      throw new Error('__ROLLBACK_PART_A__');
    }).catch((err) => {
      if (err?.message !== '__ROLLBACK_PART_A__') {
        throw err;
      }
    });

    setDefaultTestExecutor(null);

    // Part B: Real multi-connection concurrency test on isolated DB (cleaned up in finally)
    // Scenario:
    // - Product 1 (COSMIC BLUE LHD DRIVER) and Product 3 (MISTRAL LHD DRIVER) share PLASTIC-DRIVER-LHD!
    // - Seed 1 PCS of PVC #1 on line, 1 PCS of PVC #3 on line, and ONLY 1 PCS of PLASTIC-DRIVER-LHD on line.
    // - Fire two concurrent POST /api/production-entries/direct requests simultaneously (one for Product 1, one for Product 3).
    // - Exactly 1 MUST succeed (201) and the other MUST reject (409 INSUFFICIENT_LINE_PLASTIC_PART_STOCK),
    //   and PLASTIC-DRIVER-LHD line stock MUST be 0 (never negative!).
    const ppDriverLhdRes = await api(
      'GET',
      '/api/stock/plastic-parts',
      managerToken
    );
    const ppDriverLhd = (ppDriverLhdRes.data.items ?? []).find(
      (pp: any) => pp.code === 'PLASTIC-DRIVER-LHD'
    )!;

    await api('POST', '/api/materials/receipts', managerToken, {
      materialCategory: 'PVC',
      productId: 1,
      quantity: 1,
      deliveryDate: '2026-11-17',
      supplier: 'CONC-TEST',
      idempotencyKey: 't3_conc_rcpt_pvc1',
    });
    await api('POST', '/api/materials/receipts', managerToken, {
      materialCategory: 'PVC',
      productId: 3,
      quantity: 1,
      deliveryDate: '2026-11-17',
      supplier: 'CONC-TEST',
      idempotencyKey: 't3_conc_rcpt_pvc3',
    });
    await api('POST', '/api/materials/receipts', managerToken, {
      materialCategory: 'PLASTIC_PART',
      plasticPartId: ppDriverLhd.id,
      quantity: 1,
      deliveryDate: '2026-11-17',
      supplier: 'CONC-TEST',
      idempotencyKey: 't3_conc_rcpt_pp',
    });
    await api('POST', '/api/transfers', operatorToken, {
      materialCategory: 'PVC',
      productId: 1,
      quantity: 1,
      idempotencyKey: 't3_conc_tr_pvc1',
    });
    await api('POST', '/api/transfers', operatorToken, {
      materialCategory: 'PVC',
      productId: 3,
      quantity: 1,
      idempotencyKey: 't3_conc_tr_pvc3',
    });
    await api('POST', '/api/transfers', operatorToken, {
      materialCategory: 'PLASTIC_PART',
      plasticPartId: ppDriverLhd.id,
      quantity: 1,
      idempotencyKey: 't3_conc_tr_pp',
    });

    const [concA, concB] = await Promise.all([
      api('POST', '/api/production-entries/direct', operatorToken, {
        productId: 1,
        operatorFaceA: 'CA1',
        operatorFaceB: 'CA2',
        quantity: 1,
        idempotencyKey: 't3_conc_prod_p1',
      }),
      api('POST', '/api/production-entries/direct', operatorToken, {
        productId: 3,
        operatorFaceA: 'CB1',
        operatorFaceB: 'CB2',
        quantity: 1,
        idempotencyKey: 't3_conc_prod_p3',
      }),
    ]);

    const statuses = [concA.status, concB.status].sort((a, b) => a - b);
    const ppConcAfter = (
      await api('GET', '/api/stock/plastic-parts', managerToken)
    ).data.items.find((pp: any) => pp.id === ppDriverLhd.id);

    results.push({
      name: '9. Concurrent multi-connection race for shared last Plastic Part serializes cleanly (1x201, 1x409, line=0)',
      passed:
        statuses[0] === 201 &&
        statuses[1] === 409 &&
        ppConcAfter.productionLineStockBalance === 0 &&
        ppConcAfter.warehouseStockBalance === 0 &&
        ppConcAfter.stockBalance === 0,
      details: `statuses=[${concA.status}, ${concB.status}], ppLineAfter=${ppConcAfter?.productionLineStockBalance}`,
    });

    // Print report
    let allPassed = true;
    for (const r of results) {
      if (!r.passed) allPassed = false;
      console.log(`${r.passed ? 'PASS' : 'FAIL'} | ${r.name}`);
      console.log(`       ${r.details}`);
    }

    if (!allPassed) {
      process.exitCode = 1;
    }
  } finally {
    setDefaultTestExecutor(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error('Test suite crashed:', err);
    process.exit(1);
  });
