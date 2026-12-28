import * as dotenv from 'dotenv';
import { sql } from 'drizzle-orm';
import { ISOLATED_TEST_DB_NAME } from './setup_isolated_test_db.ts';

dotenv.config();

process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
process.env.POMOS_SKIP_AUTO_LISTEN = '1';
if (!process.env.POMOS_TOKEN_SECRET) {
  process.env.POMOS_TOKEN_SECRET = 'pomos_task1_isolated_test_secret_2026';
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
    await db.transaction(async (tx) => {
      setDefaultTestExecutor(tx);

      // 1. Auth guard check (401 unauth, 403 operator)
      const unauth = await api('POST', '/api/materials/receipts', null, {
        materialCategory: 'PVC',
        productId: 1,
        quantity: 5,
        deliveryDate: '2026-11-17',
        idempotencyKey: 't1_unauth',
      });
      const opForbidden = await api(
        'POST',
        '/api/materials/receipts',
        operatorToken,
        {
          materialCategory: 'PVC',
          productId: 1,
          quantity: 5,
          deliveryDate: '2026-11-17',
          idempotencyKey: 't1_op_forbidden',
        }
      );
      results.push({
        name: '1. Manager-only receipt authorization enforced',
        passed: unauth.status === 401 && opForbidden.status === 403,
        details: `unauth=${unauth.status}, operator=${opForbidden.status}`,
      });

      // 2. Receive into ALL 12 PVC references independently with notes
      const pvcInitRes = await api(
        'GET',
        '/api/stock/pvc?location=WAREHOUSE',
        managerToken
      );
      const allPvc = pvcInitRes.data.items ?? [];
      let all12Ok = allPvc.length === 12;
      for (let i = 0; i < allPvc.length; i++) {
        const item = allPvc[i];
        const qty = 10 + i;
        const r = await api('POST', '/api/materials/receipts/pvc', managerToken, {
          productId: item.id,
          quantity: qty,
          deliveryDate: '2026-11-17',
          supplier: `Supplier-PVC-${i + 1}`,
          notes: `Pallet #${i + 1} QC passed`,
          idempotencyKey: `t1_pvc_all_${item.id}`,
        });
        if (
          r.status !== 201 ||
          r.data.receipt?.stockLocation !== 'WAREHOUSE' ||
          r.data.receipt?.updatedWarehouseBalance !== qty ||
          r.data.receipt?.notes !== `Pallet #${i + 1} QC passed`
        ) {
          all12Ok = false;
        }
      }

      const pvcAfterAllRes = await api(
        'GET',
        '/api/stock/pvc?location=WAREHOUSE',
        managerToken
      );
      const pvcAfterAll = pvcAfterAllRes.data.items ?? [];
      const fpAfterPvcRes = await api(
        'GET',
        '/api/stock/finished-products',
        managerToken
      );
      const fpTotalAfterPvc = (fpAfterPvcRes.data.items ?? []).reduce(
        (s: number, it: any) => s + Number(it.stockBalance),
        0
      );
      const eachPvcIndependent = allPvc.every((orig: any, idx: number) => {
        const updated = pvcAfterAll.find((u: any) => u.id === orig.id);
        return (
          updated &&
          updated.warehouseStockBalance === 10 + idx &&
          updated.productionLineStockBalance === 0 &&
          updated.availableQuantity === 10 + idx
        );
      });
      results.push({
        name: '2. All 12 PVC references receive independently into WAREHOUSE only (Finished Products unaffected)',
        passed: all12Ok && eachPvcIndependent && fpTotalAfterPvc === 4,
        details: `pvcCount=${allPvc.length}, independentBalances=${eachPvcIndependent}, fpTotal=${fpTotalAfterPvc}`,
      });

      // 3. Receive into ALL 4 Plastic Part references independently
      const ppInitRes = await api(
        'GET',
        '/api/stock/plastic-parts?location=WAREHOUSE',
        managerToken
      );
      const allPp = ppInitRes.data.items ?? [];
      let all4Ok = allPp.length === 4;
      for (let i = 0; i < allPp.length; i++) {
        const part = allPp[i];
        const qty = 20 + i * 5;
        const r = await api(
          'POST',
          '/api/materials/receipts/plastic-parts',
          managerToken,
          {
            plasticPartId: part.id,
            quantity: qty,
            deliveryDate: '2026-11-17',
            supplier: `Supplier-PP-${i + 1}`,
            notes: `Box batch ${part.code}`,
            idempotencyKey: `t1_pp_all_${part.id}`,
          }
        );
        if (
          r.status !== 201 ||
          r.data.receipt?.stockLocation !== 'WAREHOUSE' ||
          r.data.receipt?.updatedWarehouseBalance !== qty ||
          r.data.receipt?.notes !== `Box batch ${part.code}`
        ) {
          all4Ok = false;
        }
      }
      const ppAfterAllRes = await api(
        'GET',
        '/api/stock/plastic-parts?location=WAREHOUSE',
        managerToken
      );
      const ppAfterAll = ppAfterAllRes.data.items ?? [];
      const eachPpIndependent = allPp.every((orig: any, idx: number) => {
        const updated = ppAfterAll.find((u: any) => u.id === orig.id);
        return (
          updated &&
          updated.warehouseStockBalance === 20 + idx * 5 &&
          updated.productionLineStockBalance === 0 &&
          updated.availableQuantity === 20 + idx * 5
        );
      });
      results.push({
        name: '3. All 4 Plastic Parts references receive independently into WAREHOUSE only',
        passed: all4Ok && eachPpIndependent,
        details: `ppCount=${allPp.length}, independentBalances=${eachPpIndependent}`,
      });

      // 4. Verify WAREHOUSE stock isolation when PRODUCTION_LINE stock exists
      // Insert a valid parent inventory_adjustment + PRODUCTION_LINE movement for PVC id=1 (+99) in the rolled-back tx
      const adjRes = await tx.execute(sql`
        INSERT INTO inventory_adjustments (
          stock_category, product_id, delta_quantity, previous_balance, new_balance, reason, idempotency_key, created_by
        ) VALUES (
          'PVC', 1, 99, 10, 109, 'Isolated line test', 't1_iso_line_adj_1', 'amina@epp.es'
        )
        RETURNING id
      `);
      const adjId = Number((((adjRes as any).rows ?? adjRes) as any[])[0].id);
      await tx.execute(sql`
        INSERT INTO stock_movements (
          stock_category, stock_location, product_id, movement_type, quantity, adjustment_id, reason, created_by
        ) VALUES (
          'PVC', 'PRODUCTION_LINE', 1, 'POSITIVE_ADJUSTMENT', 99, ${adjId}, 'Isolated line test', 'amina@epp.es'
        )
      `);
      const pvcWhRes = await api(
        'GET',
        '/api/stock/pvc?location=WAREHOUSE',
        managerToken
      );
      const pvcLineRes = await api(
        'GET',
        '/api/stock/pvc?location=PRODUCTION_LINE',
        managerToken
      );
      const pvc1Wh = (pvcWhRes.data.items ?? []).find((i: any) => i.id === 1);
      const pvc1Line = (pvcLineRes.data.items ?? []).find((i: any) => i.id === 1);

      // Receive +5 more PVC for id=1 -> WAREHOUSE becomes 10 + 5 = 15 (NOT 114!)
      const extraPvcR = await api(
        'POST',
        '/api/materials/receipts/pvc',
        managerToken,
        {
          productId: 1,
          quantity: 5,
          deliveryDate: '2026-11-17',
          supplier: 'Second Truck',
          notes: null,
          idempotencyKey: 't1_pvc1_extra_5',
        }
      );

      results.push({
        name: '4. WAREHOUSE quantity strictly excludes PRODUCTION_LINE stock',
        passed:
          pvc1Wh?.warehouseStockBalance === 10 &&
          pvc1Wh?.productionLineStockBalance === 99 &&
          pvc1Wh?.availableQuantity === 10 &&
          pvc1Line?.availableQuantity === 99 &&
          extraPvcR.status === 201 &&
          extraPvcR.data.receipt?.updatedWarehouseBalance === 15 &&
          extraPvcR.data.receipt?.updatedStockBalance === 15,
        details: `Before extra: WH=${pvc1Wh?.availableQuantity}, LINE=${pvc1Line?.availableQuantity}; After +5 receipt: updatedWarehouseBalance=${extraPvcR.data.receipt?.updatedWarehouseBalance}`,
      });

      // 5. DB CHECK constraint prevents receipt movements outside WAREHOUSE
      let dbCheckRejected = false;
      let violatedConstraint = '';
      const badRcRes = await tx.execute(sql`
        INSERT INTO material_receipts (
          material_category, product_id, reference_code, quantity, delivery_date, idempotency_key, created_by
        ) VALUES (
          'PVC', 1, 'A1288900A01001', 5, '2026-11-17', 't1_bad_loc_rc_1', 'amina@epp.es'
        )
        RETURNING id
      `);
      const badRcId = Number((((badRcRes as any).rows ?? badRcRes) as any[])[0].id);
      try {
        await tx.execute(sql`SAVEPOINT sp_chk_test`);
        await tx.execute(sql`
          INSERT INTO stock_movements (
            stock_category, stock_location, product_id, movement_type, quantity, receipt_id, created_by
          ) VALUES (
            'PVC', 'PRODUCTION_LINE', 1, 'PVC_RECEIPT', 5, ${badRcId}, 'amina@epp.es'
          )
        `);
      } catch (e: any) {
        violatedConstraint = e?.cause?.constraint ?? e?.constraint ?? '';
        dbCheckRejected =
          (e?.cause?.code ?? e?.code) === '23514' &&
          violatedConstraint === 'chk_stock_movements_location_rules';
        await tx.execute(sql`ROLLBACK TO SAVEPOINT sp_chk_test`);
      }
      results.push({
        name: '5. PostgreSQL CHECK constraint rejects PVC_RECEIPT/PLASTIC_PART_RECEIPT outside WAREHOUSE',
        passed: dbCheckRejected,
        details: `Constraint=${violatedConstraint}, triggered=${dbCheckRejected}`,
      });

      // 6. Idempotency replay & conflict handling (including notes sensitivity)
      const cntBeforeRes = await tx.execute(sql`
        SELECT
          (SELECT COUNT(*)::int FROM material_receipts) AS rc_cnt,
          (SELECT COUNT(*)::int FROM stock_movements WHERE movement_type IN ('PVC_RECEIPT', 'PLASTIC_PART_RECEIPT')) AS sm_cnt
      `);
      const cntBefore = (((cntBeforeRes as any).rows ?? cntBeforeRes) as any[])[0];

      const replay = await api(
        'POST',
        '/api/materials/receipts/pvc',
        managerToken,
        {
          productId: allPvc[0].id,
          quantity: 10,
          deliveryDate: '2026-11-17',
          supplier: 'Supplier-PVC-1',
          notes: 'Pallet #1 QC passed',
          idempotencyKey: `t1_pvc_all_${allPvc[0].id}`,
        }
      );

      const conflictNotes = await api(
        'POST',
        '/api/materials/receipts/pvc',
        managerToken,
        {
          productId: allPvc[0].id,
          quantity: 10,
          deliveryDate: '2026-11-17',
          supplier: 'Supplier-PVC-1',
          notes: 'Modified notes value',
          idempotencyKey: `t1_pvc_all_${allPvc[0].id}`,
        }
      );

      const cntAfterRes = await tx.execute(sql`
        SELECT
          (SELECT COUNT(*)::int FROM material_receipts) AS rc_cnt,
          (SELECT COUNT(*)::int FROM stock_movements WHERE movement_type IN ('PVC_RECEIPT', 'PLASTIC_PART_RECEIPT')) AS sm_cnt
      `);
      const cntAfter = (((cntAfterRes as any).rows ?? cntAfterRes) as any[])[0];

      results.push({
        name: '6. Duplicate submissions with identical payload replay (200) and differing payload reject (409) with 0 extra rows',
        passed:
          replay.status === 200 &&
          replay.data.idempotentReplay === true &&
          conflictNotes.status === 409 &&
          conflictNotes.data.code === 'DUPLICATE_IDEMPOTENCY_KEY' &&
          cntBefore.rc_cnt === cntAfter.rc_cnt &&
          cntBefore.sm_cnt === cntAfter.sm_cnt,
        details: `replay=${replay.status}(idempotentReplay=${replay.data.idempotentReplay}), notesConflict=${conflictNotes.status}(${conflictNotes.data.code}), receipts=${cntBefore.rc_cnt}->${cntAfter.rc_cnt}`,
      });

      // 7. History & movement log preserve notes, supplier, deliveryDate, stockLocation, currentWarehouseBalance
      const histRes = await api('GET', '/api/materials/receipts', managerToken);
      const movWhRes = await api(
        'GET',
        '/api/stock/movements?stockLocation=WAREHOUSE&transactionType=RECEIPT',
        managerToken
      );
      const badLocRes = await api(
        'GET',
        '/api/stock/pvc?location=INVALID_LOC',
        managerToken
      );
      const pvc1ReceiptInHist = (histRes.data.receipts ?? []).find(
        (r: any) =>
          r.materialCategory === 'PVC' &&
          r.productId === 1 &&
          r.notes === 'Pallet #1 QC passed'
      );
      const pvc1Mov = (movWhRes.data.movements ?? []).find(
        (m: any) =>
          m.stockCategory === 'PVC' &&
          m.productId === 1 &&
          m.notes === 'Pallet #1 QC passed'
      );
      results.push({
        name: '7. History and stock movement endpoints preserve notes, supplier, deliveryDate, WAREHOUSE stockLocation',
        passed:
          histRes.status === 200 &&
          Boolean(pvc1ReceiptInHist) &&
          pvc1ReceiptInHist.supplier === 'Supplier-PVC-1' &&
          pvc1ReceiptInHist.deliveryDate === '2026-11-17' &&
          pvc1ReceiptInHist.stockLocation === 'WAREHOUSE' &&
          pvc1ReceiptInHist.updatedWarehouseBalance === 15 &&
          movWhRes.status === 200 &&
          Boolean(pvc1Mov) &&
          pvc1Mov.stockLocation === 'WAREHOUSE' &&
          badLocRes.status === 400 &&
          badLocRes.data.code === 'INVALID_STOCK_LOCATION',
        details: `histCount=${histRes.data.count}, movWhCount=${movWhRes.data.count}, updatedWhBal=${pvc1ReceiptInHist?.updatedWarehouseBalance}, badLoc=${badLocRes.status}`,
      });

      throw new Error('__INTENTIONAL_TASK1_TEST_ROLLBACK__');
    });
  } catch (err: any) {
    if (err?.message !== '__INTENTIONAL_TASK1_TEST_ROLLBACK__') {
      throw err;
    }
  } finally {
    setDefaultTestExecutor(null);
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (global._postgresPool) {
      await global._postgresPool.end();
    }
  }

  console.log('\n=== TASK 1 INCOMING MATERIAL -> WAREHOUSE TEST RESULTS ===');
  for (const r of results) {
    console.log(`[${r.passed ? 'PASS' : 'FAIL'}] ${r.name}\n       -> ${r.details}`);
  }
  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    process.exit(1);
  }
  console.log(`\nALL ${results.length} TASK 1 TESTS PASSED!`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error in test_task1_incoming_warehouse:', err);
  process.exit(1);
});
