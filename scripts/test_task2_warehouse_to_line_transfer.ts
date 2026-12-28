import * as dotenv from 'dotenv';
import { sql } from 'drizzle-orm';
import { ISOLATED_TEST_DB_NAME } from './setup_isolated_test_db.ts';

dotenv.config();

process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
process.env.POMOS_SKIP_AUTO_LISTEN = '1';
if (!process.env.POMOS_TOKEN_SECRET) {
  process.env.POMOS_TOKEN_SECRET = 'pomos_task2_isolated_test_secret_2026';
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
  const { setDefaultTestExecutor, ensureCatalogueInitialized } = await import(
    '../src/db/repository.ts'
  );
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
    // Part A: Rolled-back transactional tests for complete API & repository invariants
    await db.transaction(async (tx) => {
      setDefaultTestExecutor(tx);

      // 1. Auth checks on transfer endpoints
      const unauthPost = await api('POST', '/api/transfers', null, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 1,
        idempotencyKey: 't2_unauth',
      });
      const unauthGet = await api('GET', '/api/transfers', null);
      const opGetTransfers = await api('GET', '/api/transfers', operatorToken);
      const opGetMovements = await api(
        'GET',
        '/api/stock/movements',
        operatorToken
      );

      results.push({
        name: '1. Auth checks: 401 unauth, OPERATOR allowed on /api/transfers, 403 on /api/stock/movements',
        passed:
          unauthPost.status === 401 &&
          unauthGet.status === 401 &&
          opGetTransfers.status === 200 &&
          opGetMovements.status === 403,
        details: `unauthPost=${unauthPost.status}, unauthGet=${unauthGet.status}, opGetTransfers=${opGetTransfers.status}, opGetMovements=${opGetMovements.status}`,
      });

      // 2. Receive 20 PCS of PVC #1 into WAREHOUSE, then independently transfer 7 PCS to PRODUCTION_LINE
      const pvcBeforeRes = await api('GET', '/api/stock/pvc', managerToken);
      const pvcBeforeMap = new Map<number, any>(
        (pvcBeforeRes.data.items ?? []).map((i: any) => [i.id, i])
      );
      const ppBeforeRes = await api('GET', '/api/stock/plastic-parts', managerToken);
      const ppBeforeMap = new Map<number, any>(
        (ppBeforeRes.data.items ?? []).map((i: any) => [i.id, i])
      );

      const rcPvc = await api('POST', '/api/materials/receipts/pvc', managerToken, {
        productId: 1,
        quantity: 20,
        deliveryDate: '2026-11-17',
        supplier: 'PVC Supplier A',
        notes: 'Initial truck batch',
        idempotencyKey: 't2_rc_pvc_1',
      });

      const fpBefore = await api('GET', '/api/stock/finished-products', managerToken);
      const fpTotalBefore = (fpBefore.data.items ?? []).reduce(
        (sum: number, item: any) => sum + Number(item.stockBalance),
        0
      );

      const trfPvc = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 7,
        notes: 'Shift A PVC Transfer',
        idempotencyKey: 't2_trf_pvc_1',
      });

      const pvcAfter = await api('GET', '/api/stock/pvc', managerToken);
      const pvc1Before = pvcBeforeMap.get(1) ?? { warehouseStockBalance: 0, productionLineStockBalance: 0, stockBalance: 0 };
      const pvc1After = (pvcAfter.data.items ?? []).find((i: any) => i.id === 1);
      const expectedPvc1Wh = Number(pvc1Before.warehouseStockBalance ?? 0) + 20 - 7;
      const expectedPvc1Line = Number(pvc1Before.productionLineStockBalance ?? 0) + 7;
      const expectedPvc1Total = expectedPvc1Wh + expectedPvc1Line;

      const otherPvcUntouched = (pvcAfter.data.items ?? [])
        .filter((i: any) => i.id !== 1)
        .every((i: any) => {
          const prev = pvcBeforeMap.get(i.id);
          return (
            prev &&
            i.warehouseStockBalance === prev.warehouseStockBalance &&
            i.productionLineStockBalance === prev.productionLineStockBalance &&
            i.stockBalance === prev.stockBalance
          );
        });

      const ppAfterPvcTrf = await api(
        'GET',
        '/api/stock/plastic-parts',
        managerToken
      );
      const ppUntouchedAfterPvc = (ppAfterPvcTrf.data.items ?? []).every(
        (pp: any) => {
          const prev = ppBeforeMap.get(pp.id);
          return (
            prev &&
            pp.warehouseStockBalance === prev.warehouseStockBalance &&
            pp.productionLineStockBalance === prev.productionLineStockBalance &&
            pp.stockBalance === prev.stockBalance
          );
        }
      );

      const fpAfterPvc = await api(
        'GET',
        '/api/stock/finished-products',
        managerToken
      );
      const fpTotalAfterPvc = (fpAfterPvc.data.items ?? []).reduce(
        (sum: number, item: any) => sum + Number(item.stockBalance),
        0
      );

      const pvcMovRes = await tx.execute(sql`
        SELECT id, stock_category, stock_location, source_location, destination_location, movement_type, quantity, transfer_id, created_by
        FROM stock_movements
        WHERE transfer_id = ${Number(trfPvc.data.transfer?.id ?? -1)}
      `);
      const pvcMovRows = ((pvcMovRes as any).rows ?? pvcMovRes) as any[];

      results.push({
        name: '2. Independent PVC transfer decreases WAREHOUSE & increases PRODUCTION_LINE with 1 traceable movement',
        passed:
          rcPvc.status === 201 &&
          trfPvc.status === 201 &&
          trfPvc.data.transfer?.updatedWarehouseBalance === expectedPvc1Wh &&
          trfPvc.data.transfer?.updatedProductionLineBalance === expectedPvc1Line &&
          trfPvc.data.transfer?.sourceLocation === 'WAREHOUSE' &&
          trfPvc.data.transfer?.destinationLocation === 'PRODUCTION_LINE' &&
          trfPvc.data.transfer?.createdBy === operator.email &&
          pvc1After?.warehouseStockBalance === expectedPvc1Wh &&
          pvc1After?.productionLineStockBalance === expectedPvc1Line &&
          pvc1After?.stockBalance === expectedPvc1Total &&
          otherPvcUntouched &&
          ppUntouchedAfterPvc &&
          fpTotalBefore === fpTotalAfterPvc &&
          pvcMovRows.length === 1 &&
          pvcMovRows[0].movement_type === 'WAREHOUSE_TO_LINE_TRANSFER' &&
          pvcMovRows[0].stock_location === 'PRODUCTION_LINE' &&
          pvcMovRows[0].source_location === 'WAREHOUSE' &&
          pvcMovRows[0].destination_location === 'PRODUCTION_LINE' &&
          Number(pvcMovRows[0].quantity) === 7,
        details: `status=${trfPvc.status}, WH=${pvc1After?.warehouseStockBalance}, LINE=${pvc1After?.productionLineStockBalance}, total=${pvc1After?.stockBalance}, movRows=${pvcMovRows.length}, otherUntouched=${otherPvcUntouched && ppUntouchedAfterPvc}`,
      });

      // 3. Independent Plastic Part transfer (via /api/wrapping compat endpoint) with no PVC pairing
      const rcPp = await api(
        'POST',
        '/api/materials/receipts/plastic-parts',
        managerToken,
        {
          plasticPartId: 2,
          quantity: 15,
          deliveryDate: '2026-11-17',
          supplier: 'Plastic Supplier B',
          notes: 'Plastic delivery batch',
          idempotencyKey: 't2_rc_pp_2',
        }
      );

      const trfPp = await api('POST', '/api/wrapping', operatorToken, {
        materialCategory: 'PLASTIC_PART',
        plasticPartId: 2,
        quantity: 6,
        notes: 'Shift A Plastic Transfer',
        idempotencyKey: 't2_trf_pp_2',
      });

      const ppAfter = await api('GET', '/api/stock/plastic-parts', managerToken);
      const pp2After = (ppAfter.data.items ?? []).find((i: any) => i.id === 2);

      const ppMovRes = await tx.execute(sql`
        SELECT id, stock_category, stock_location, source_location, destination_location, movement_type, quantity, transfer_id
        FROM stock_movements
        WHERE transfer_id = ${Number(trfPp.data.transfer?.id ?? -1)}
      `);
      const ppMovRows = ((ppMovRes as any).rows ?? ppMovRes) as any[];

      results.push({
        name: '3. Independent Plastic Part transfer works without matching PVC quantities',
        passed:
          rcPp.status === 201 &&
          trfPp.status === 201 &&
          trfPp.data.transfer?.materialCategory === 'PLASTIC_PART' &&
          trfPp.data.transfer?.updatedWarehouseBalance === 9 &&
          trfPp.data.transfer?.updatedProductionLineBalance === 6 &&
          pp2After?.warehouseStockBalance === 9 &&
          pp2After?.productionLineStockBalance === 6 &&
          pp2After?.stockBalance === 15 &&
          ppMovRows.length === 1 &&
          ppMovRows[0].stock_category === 'PLASTIC_PART' &&
          ppMovRows[0].movement_type === 'WAREHOUSE_TO_LINE_TRANSFER',
        details: `status=${trfPp.status}, WH=${pp2After?.warehouseStockBalance}, LINE=${pp2After?.productionLineStockBalance}, total=${pp2After?.stockBalance}, movRows=${ppMovRows.length}`,
      });

      // 4. Excess transfer rejection (must fail 409 INSUFFICIENT_WAREHOUSE_STOCK even when total >= qty)
      const cntBeforeRejectRes = await tx.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM material_transfers
      `);
      const cntBeforeReject = Number(
        (((cntBeforeRejectRes as any).rows ?? cntBeforeRejectRes) as any[])[0].cnt
      );

      const exceedPvc = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 14, // WH is 13, total is 20 -> must still reject!
        idempotencyKey: 't2_exceed_pvc_1',
      });
      const zeroPvc = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 2,
        quantity: 1, // WH is 0
        idempotencyKey: 't2_zero_pvc_2',
      });
      const exceedPp = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PLASTIC_PART',
        plasticPartId: 2,
        quantity: 10, // WH is 9
        idempotencyKey: 't2_exceed_pp_2',
      });

      const cntAfterRejectRes = await tx.execute(sql`
        SELECT COUNT(*)::int AS cnt FROM material_transfers
      `);
      const cntAfterReject = Number(
        (((cntAfterRejectRes as any).rows ?? cntAfterRejectRes) as any[])[0].cnt
      );

      results.push({
        name: '4. Transfers exceeding available WAREHOUSE balance are rejected (409 INSUFFICIENT_WAREHOUSE_STOCK)',
        passed:
          exceedPvc.status === 409 &&
          exceedPvc.data.code === 'INSUFFICIENT_WAREHOUSE_STOCK' &&
          zeroPvc.status === 409 &&
          zeroPvc.data.code === 'INSUFFICIENT_WAREHOUSE_STOCK' &&
          exceedPp.status === 409 &&
          exceedPp.data.code === 'INSUFFICIENT_WAREHOUSE_STOCK' &&
          cntBeforeReject === cntAfterReject,
        details: `exceedPvc=${exceedPvc.status}(${exceedPvc.data.code}), zeroPvc=${zeroPvc.status}, exceedPp=${exceedPp.status}, rows=${cntBeforeReject}->${cntAfterReject}`,
      });

      // 5. Validation guards (invalid quantity, missing key, wrong category/ref combos)
      const badQtyZero = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 0,
        idempotencyKey: 't2_bad_qty_0',
      });
      const badQtyFloat = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 2.5,
        idempotencyKey: 't2_bad_qty_float',
      });
      const badKey = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 1,
        idempotencyKey: '   ',
      });
      const badCrossRef = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        plasticPartId: 2,
        quantity: 1,
        idempotencyKey: 't2_bad_cross',
      });
      const badMismatch = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        reference: 'INVALID-REF-999',
        quantity: 1,
        idempotencyKey: 't2_bad_mismatch',
      });

      results.push({
        name: '5. Input validation rejects invalid quantities, blank idempotency key, and mismatched references',
        passed:
          badQtyZero.status === 400 &&
          badQtyFloat.status === 400 &&
          badKey.status === 400 &&
          badCrossRef.status === 400 &&
          badMismatch.status === 400,
        details: `qty0=${badQtyZero.status}, float=${badQtyFloat.status}, key=${badKey.status}, cross=${badCrossRef.status}, mismatch=${badMismatch.status}`,
      });

      // 6. Idempotency replay & conflict checks
      const replayPvc = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 7,
        notes: 'Shift A PVC Transfer',
        idempotencyKey: 't2_trf_pvc_1',
      });
      const conflictPvcQty = await api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 5,
        notes: 'Shift A PVC Transfer',
        idempotencyKey: 't2_trf_pvc_1',
      });
      const conflictPvcNotes = await api(
        'POST',
        '/api/transfers',
        operatorToken,
        {
          materialCategory: 'PVC',
          productId: 1,
          quantity: 7,
          notes: 'Tampered notes',
          idempotencyKey: 't2_trf_pvc_1',
        }
      );

      results.push({
        name: '6. Idempotent retry replays without duplicate transfer (200) & conflicting payload rejects (409)',
        passed:
          replayPvc.status === 200 &&
          replayPvc.data.idempotentReplay === true &&
          replayPvc.data.transfer?.id === trfPvc.data.transfer?.id &&
          replayPvc.data.transfer?.updatedWarehouseBalance === 13 &&
          replayPvc.data.transfer?.updatedProductionLineBalance === 7 &&
          conflictPvcQty.status === 409 &&
          conflictPvcQty.data.code === 'DUPLICATE_IDEMPOTENCY_KEY' &&
          conflictPvcNotes.status === 409 &&
          conflictPvcNotes.data.code === 'DUPLICATE_IDEMPOTENCY_KEY',
        details: `replay=${replayPvc.status}(replay=${replayPvc.data.idempotentReplay}), qtyConflict=${conflictPvcQty.status}, notesConflict=${conflictPvcNotes.status}`,
      });

      // 7. Transfer history filters & Movement log traceability
      const histAll = await api('GET', '/api/transfers', operatorToken);
      const histPvc = await api(
        'GET',
        '/api/transfers?materialCategory=PVC',
        operatorToken
      );
      const histPp = await api(
        'GET',
        '/api/transfers?materialCategory=PLASTIC_PART',
        operatorToken
      );
      const movTransfers = await api(
        'GET',
        '/api/stock/movements?transactionType=TRANSFER',
        managerToken
      );
      const pvcMovItem = (movTransfers.data.movements ?? []).find(
        (m: any) => m.transferId === trfPvc.data.transfer?.id
      );

      results.push({
        name: '7. Transfer history filters and Movement Log include source/destination, transferId, user, and notes',
        passed:
          histAll.status === 200 &&
          histAll.data.count === 2 &&
          histPvc.data.count === 1 &&
          histPp.data.count === 1 &&
          histPvc.data.transfers[0]?.sourceLocation === 'WAREHOUSE' &&
          histPvc.data.transfers[0]?.destinationLocation === 'PRODUCTION_LINE' &&
          histPvc.data.transfers[0]?.notes === 'Shift A PVC Transfer' &&
          movTransfers.status === 200 &&
          movTransfers.data.count === 2 &&
          pvcMovItem?.movementType === 'WAREHOUSE_TO_LINE_TRANSFER' &&
          pvcMovItem?.transactionType === 'TRANSFER' &&
          pvcMovItem?.sourceLocation === 'WAREHOUSE' &&
          pvcMovItem?.destinationLocation === 'PRODUCTION_LINE' &&
          pvcMovItem?.notes === 'Shift A PVC Transfer',
        details: `all=${histAll.data.count}, pvc=${histPvc.data.count}, pp=${histPp.data.count}, movTransfers=${movTransfers.data.count}`,
      });

      // 8. Downward inventory adjustment guard prevents negative WAREHOUSE balance when line stock exists
      const badAdj = await api('POST', '/api/stock/adjustments', managerToken, {
        stockCategory: 'PVC',
        productId: 1,
        newQuantity: 6, // current total=20 (WH=13, LINE=7) -> delta=-14 -> WH would be -1!
        reason: 'Audit over-deduction test',
        idempotencyKey: 't2_bad_adj_wh',
      });
      const validAdj = await api('POST', '/api/stock/adjustments', managerToken, {
        stockCategory: 'PVC',
        productId: 1,
        newQuantity: 15, // delta=-5 -> WH becomes 8, LINE stays 7
        reason: 'Valid warehouse write-off',
        idempotencyKey: 't2_valid_adj_wh',
      });

      results.push({
        name: '8. Downward inventory adjustment prevents negative WAREHOUSE balance while allowing valid warehouse reduction',
        passed:
          badAdj.status === 400 &&
          badAdj.data.code === 'NEGATIVE_STOCK_NOT_ALLOWED' &&
          validAdj.status === 200 &&
          validAdj.data.adjustment?.newBalance === 15,
        details: `badAdj=${badAdj.status}(${badAdj.data.code}), validAdj=${validAdj.status}(newBalance=${validAdj.data.adjustment?.newBalance})`,
      });

      throw new Error('__INTENTIONAL_TASK2_TEST_ROLLBACK__');
    });
  } catch (err: any) {
    if (err?.message !== '__INTENTIONAL_TASK2_TEST_ROLLBACK__') {
      throw err;
    }
  } finally {
    setDefaultTestExecutor(null);
  }

  // Part B: Real concurrency test across two simultaneous HTTP requests on isolated pomos_test_phase2b_db
  try {
    const beforeConcRes = await api('GET', '/api/stock/pvc', managerToken);
    const pvc3Before = (beforeConcRes.data.items ?? []).find(
      (i: any) => i.id === 3
    ) ?? {
      warehouseStockBalance: 0,
      productionLineStockBalance: 0,
      stockBalance: 0,
    };

    const rcConc = await api(
      'POST',
      '/api/materials/receipts/pvc',
      managerToken,
      {
        productId: 3,
        quantity: 10,
        deliveryDate: '2026-11-17',
        supplier: 'Concurrency Test Truck',
        idempotencyKey: `t2_conc_rc_${Date.now()}`,
      }
    );

    const whAvailAfterRc = Number(pvc3Before.warehouseStockBalance ?? 0) + 10;
    const reqQtyConc = Math.floor(whAvailAfterRc / 2) + 1;
    const expectedWhAfterConc = whAvailAfterRc - reqQtyConc;
    const expectedLineAfterConc =
      Number(pvc3Before.productionLineStockBalance ?? 0) + reqQtyConc;
    const expectedTotalAfterConc = expectedWhAfterConc + expectedLineAfterConc;

    const [c1, c2] = await Promise.all([
      api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 3,
        quantity: reqQtyConc,
        idempotencyKey: `t2_conc_1_${Date.now()}`,
      }),
      api('POST', '/api/transfers', operatorToken, {
        materialCategory: 'PVC',
        productId: 3,
        quantity: reqQtyConc,
        idempotencyKey: `t2_conc_2_${Date.now()}`,
      }),
    ]);

    const pvcConcRes = await api('GET', '/api/stock/pvc', managerToken);
    const pvc3 = (pvcConcRes.data.items ?? []).find((i: any) => i.id === 3);

    const statuses = [c1.status, c2.status].sort((a, b) => a - b);
    results.push({
      name: '9. Concurrent transfers competing for same WAREHOUSE stock serialize atomically (one 201, one 409)',
      passed:
        rcConc.status === 201 &&
        statuses[0] === 201 &&
        statuses[1] === 409 &&
        pvc3?.warehouseStockBalance === expectedWhAfterConc &&
        pvc3?.productionLineStockBalance === expectedLineAfterConc &&
        pvc3?.stockBalance === expectedTotalAfterConc,
      details: `statuses=[${statuses.join(', ')}], WH=${pvc3?.warehouseStockBalance}, LINE=${pvc3?.productionLineStockBalance}, total=${pvc3?.stockBalance}`,
    });
  } finally {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (global._postgresPool) {
      await global._postgresPool.end();
    }
  }

  console.log('\n=== TASK 2 WAREHOUSE -> PRODUCTION LINE TRANSFER TEST RESULTS ===');
  for (const r of results) {
    console.log(
      `[${r.passed ? 'PASS' : 'FAIL'}] ${r.name}\n       -> ${r.details}`
    );
  }
  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    process.exit(1);
  }
  console.log(`\nALL ${results.length} TASK 2 TESTS PASSED!`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error in test_task2_warehouse_to_line_transfer:', err);
  process.exit(1);
});
