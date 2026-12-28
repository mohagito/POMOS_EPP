import * as dotenv from 'dotenv';
import pg from 'pg';
import { sql } from 'drizzle-orm';
import {
  ISOLATED_TEST_DB_NAME,
  provisionIsolatedTestDatabase,
} from './setup_isolated_test_db.ts';

dotenv.config();

// Force isolated test database and test flags BEFORE importing any application modules
process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
process.env.POMOS_SKIP_AUTO_LISTEN = '1';
if (!process.env.POMOS_TOKEN_SECRET) {
  process.env.POMOS_TOKEN_SECRET = 'pomos_phase2b_isolated_test_secret_key_2026';
}

const { Client } = pg;

interface TestOutcome {
  id: number | string;
  name: string;
  passed: boolean;
  details: string;
}

async function getLiveSnapshotCounts(db: any) {
  const res = await db.execute(sql`
    SELECT
      current_database() AS current_db,
      (SELECT COUNT(*)::int FROM users) AS users_cnt,
      (SELECT COUNT(*)::int FROM products) AS products_cnt,
      (SELECT COUNT(*)::int FROM plastic_parts) AS plastic_parts_cnt,
      (SELECT COUNT(*)::int FROM qr_codes) AS qr_codes_cnt,
      (SELECT COUNT(*)::int FROM production_entries) AS production_entries_cnt,
      (SELECT COUNT(*)::int FROM stock_movements WHERE movement_type = 'INVENTORY_ADJUSTMENT') AS legacy_adj_entries_cnt,
      (SELECT COUNT(*)::int FROM stock_movements) AS stock_movements_cnt,
      (SELECT COUNT(*)::int FROM material_receipts) AS material_receipts_cnt,
      (SELECT COUNT(*)::int FROM wrapping_operations) AS wrapping_operations_cnt,
      (SELECT COUNT(*)::int FROM inventory_adjustments) AS inventory_adjustments_cnt,
      (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_movements WHERE stock_category = 'FINISHED_PRODUCT') AS total_fp_stock,
      (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_movements WHERE stock_category = 'PVC') AS total_pvc_stock,
      (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_movements WHERE stock_category = 'PLASTIC_PART') AS total_pp_stock
  `);
  return (((res as any).rows ?? res) as any[])[0];
}

const TRACKED_SEQUENCES: Array<{ seq: string; table: string }> = [
  { seq: 'material_receipts_id_seq', table: 'material_receipts' },
  { seq: 'wrapping_operations_id_seq', table: 'wrapping_operations' },
  { seq: 'inventory_adjustments_id_seq', table: 'inventory_adjustments' },
  { seq: 'qr_codes_id_seq', table: 'qr_codes' },
  { seq: 'production_entries_id_seq', table: 'production_entries' },
  { seq: 'stock_movements_id_seq', table: 'stock_movements' },
];

interface SequenceSnapshot {
  last_value: string;
  is_called: boolean;
  table_max_id: string | null;
}

async function syncSequencesToTableMaxId(client: pg.Client) {
  for (const { seq, table } of TRACKED_SEQUENCES) {
    const maxRes = await client.query(
      `SELECT MAX(id)::bigint AS max_id FROM "${table}"`
    );
    const maxId = maxRes.rows[0]?.max_id;
    if (maxId === null || maxId === undefined) {
      await client.query(`SELECT setval($1, 1, false)`, [seq]);
    } else {
      await client.query(`SELECT setval($1, $2, true)`, [seq, String(maxId)]);
    }
  }
}

async function captureSequenceStates(
  client: pg.Client
): Promise<Record<string, SequenceSnapshot>> {
  const states: Record<string, SequenceSnapshot> = {};
  for (const { seq, table } of TRACKED_SEQUENCES) {
    const r = await client.query(
      `SELECT s.last_value::text AS last_value, s.is_called, (SELECT MAX(id)::bigint::text FROM "${table}") AS table_max_id FROM "${seq}" s`
    );
    states[seq] = r.rows[0];
  }
  return states;
}

async function restoreSequenceStates(
  client: pg.Client,
  states: Record<string, SequenceSnapshot>
) {
  for (const { seq, table } of TRACKED_SEQUENCES) {
    const st = states[seq];
    if (!st) continue;
    const maxRes = await client.query(
      `SELECT MAX(id)::bigint AS max_id FROM "${table}"`
    );
    const currentMaxId = maxRes.rows[0]?.max_id;
    if (currentMaxId === null || currentMaxId === undefined) {
      // Empty table: if baseline was uncalled at 1, restore (1, false)
      const targetVal = Math.max(1, Number(st.last_value || 1));
      await client.query(`SELECT setval($1, $2, $3)`, [
        seq,
        String(targetVal),
        st.is_called,
      ]);
    } else {
      // Non-empty table: never rewind below current MAX(id) in the table
      const safeVal = Math.max(
        Number(st.last_value || 1),
        Number(currentMaxId)
      );
      await client.query(`SELECT setval($1, $2, true)`, [seq, String(safeVal)]);
    }
  }
}

async function main() {
  if (process.env.SQL_DB_NAME !== ISOLATED_TEST_DB_NAME) {
    throw new Error(
      `SAFETY ABORT: SQL_DB_NAME must be "${ISOLATED_TEST_DB_NAME}", got "${process.env.SQL_DB_NAME}".`
    );
  }

  // Dynamically import application modules AFTER process.env.SQL_DB_NAME is locked to pomos_test_phase2b_db
  const { db } = await import('../src/db/index.ts');
  const { createApiApp } = await import('../server.ts');
  const { issueSignedPomosToken } = await import('../src/lib/sessionToken.ts');
  const {
    setDefaultTestExecutor,
    ensureCatalogueInitialized,
  } = await import('../src/db/repository.ts');
  const { getUsers } = await import('../src/db/users.ts');

  const outcomes: TestOutcome[] = [];

  const beforeCounts = await getLiveSnapshotCounts(db);
  if (beforeCounts.current_db !== ISOLATED_TEST_DB_NAME) {
    throw new Error(
      `SAFETY ABORT: Drizzle pool connected to "${beforeCounts.current_db}" instead of "${ISOLATED_TEST_DB_NAME}"!`
    );
  }
  console.log('Verified Application Pool current_database():', beforeCounts.current_db);

  // Ensure one-time catalogue/plastic_parts initialization completes BEFORE opening the single-connection test transaction
  await ensureCatalogueInitialized();

  console.log('Pre-Test Isolated DB Counts:', JSON.stringify(beforeCounts));

  const seqClient = new Client({
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: ISOLATED_TEST_DB_NAME,
  });
  await seqClient.connect();
  const seqDbCheck = await seqClient.query('SELECT current_database() AS db');
  if (seqDbCheck.rows[0]?.db !== ISOLATED_TEST_DB_NAME) {
    throw new Error(
      `SAFETY ABORT: seqClient connected to "${seqDbCheck.rows[0]?.db}" instead of "${ISOLATED_TEST_DB_NAME}"!`
    );
  }
  console.log('Verified Sequence Client current_database():', seqDbCheck.rows[0]?.db);

  // Synchronize all 6 sequences dynamically to actual table MAX(id) (and (1, false) for empty tables)
  await syncSequencesToTableMaxId(seqClient);

  const initialSequences = await captureSequenceStates(seqClient);
  let finalSequences: Record<string, SequenceSnapshot> = {};
  console.log('Pre-Test Sequence States (aligned to MAX(id)):', JSON.stringify(initialSequences));

  const provisionedUsers = await getUsers();
  const managerUser = provisionedUsers.find((u) => u.role === 'MANAGER');
  const operatorUser = provisionedUsers.find((u) => u.role === 'OPERATOR');
  if (!managerUser || !operatorUser) {
    throw new Error('Provisioned MANAGER and OPERATOR accounts not found in isolated users table.');
  }

  // Issue real signed POMOS bearer tokens for provisioned accounts in isolated `users`
  const managerToken = issueSignedPomosToken({
    uid: managerUser.uid,
    email: managerUser.email,
  });
  const operatorToken = issueSignedPomosToken({
    uid: operatorUser.uid,
    email: operatorUser.email,
  });

  const app = createApiApp();
  const server = await new Promise<import('http').Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function apiRequest(
    method: string,
    path: string,
    options?: {
      token?: string | null;
      body?: any;
    }
  ): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options?.token) {
      headers['Authorization'] = `Bearer ${options.token}`;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body:
        options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  try {
    // =========================================================================
    // PART 1: Run Tests 1..20 inside a rolled-back PostgreSQL transaction
    // =========================================================================
    try {
      await db.transaction(async (tx) => {
        setDefaultTestExecutor(tx);

        // ---------------------------------------------------------------------
        // TEST 1: Unauthenticated receipt request
        // ---------------------------------------------------------------------
        const t1 = await apiRequest('POST', '/api/materials/receipts', {
          body: {
            materialCategory: 'PVC',
            productId: 1,
            quantity: 10,
            deliveryDate: '2026-11-16',
            idempotencyKey: 'p2b_unauth_receipt_01',
          },
        });
        outcomes.push({
          id: 1,
          name: 'Unauthenticated receipt request rejected (401)',
          passed: t1.status === 401 && t1.data.code === 'MISSING_TOKEN',
          details: `HTTP ${t1.status} (${t1.data.code}): ${t1.data.error}`,
        });

        // ---------------------------------------------------------------------
        // TEST 2: Operator receipt request
        // ---------------------------------------------------------------------
        const t2 = await apiRequest('POST', '/api/materials/receipts', {
          token: operatorToken,
          body: {
            materialCategory: 'PVC',
            productId: 1,
            quantity: 10,
            deliveryDate: '2026-11-16',
            idempotencyKey: 'p2b_op_receipt_01',
          },
        });
        outcomes.push({
          id: 2,
          name: 'Operator receipt request rejected (403)',
          passed:
            t2.status === 403 && t2.data.code === 'INSUFFICIENT_PERMISSIONS',
          details: `HTTP ${t2.status} (${t2.data.code}): ${t2.data.error}`,
        });

        // ---------------------------------------------------------------------
        // TEST 3: Manager PVC receipt
        // ---------------------------------------------------------------------
        const t3 = await apiRequest('POST', '/api/materials/receipts/pvc', {
          token: managerToken,
          body: {
            productId: 1, // A1288900A01001 (BEZEL LHD DRIVER SIDE)
            quantity: 25,
            deliveryDate: '2026-11-16',
            supplier: 'EPP NATUR PVC',
            idempotencyKey: 'p2b_mgr_pvc_receipt_01',
          },
        });
        const t3StockCheck = await apiRequest('GET', '/api/stock/pvc', {
          token: managerToken,
        });
        const t3PvcItem = t3StockCheck.data.items?.find((i: any) => i.id === 1);
        outcomes.push({
          id: 3,
          name: 'Manager PVC receipt registered (201)',
          passed:
            t3.status === 201 &&
            t3.data.success === true &&
            t3.data.idempotentReplay === false &&
            t3.data.receipt?.id > 0 &&
            t3.data.receipt?.movementId > 0 &&
            t3.data.receipt?.materialCategory === 'PVC' &&
            t3.data.receipt?.productId === 1 &&
            t3.data.receipt?.referenceCode === 'A1288900A01001' &&
            t3.data.receipt?.quantity === 25 &&
            t3.data.receipt?.updatedStockBalance === 25 &&
            t3PvcItem?.availableQuantity === 25 &&
            t3.data.receipt?.createdBy === managerUser.email,
          details: `HTTP ${t3.status}: receiptId=${t3.data.receipt?.id}, movementId=${t3.data.receipt?.movementId}, reference=${t3.data.receipt?.referenceCode}, createdBy=${t3.data.receipt?.createdBy}, updatedStockBalance=${t3.data.receipt?.updatedStockBalance} PCS (verified GET /api/stock/pvc=${t3PvcItem?.availableQuantity} PCS)`,
        });

        // ---------------------------------------------------------------------
        // TEST 4: Manager Plastic Part receipt
        // ---------------------------------------------------------------------
        const t4 = await apiRequest(
          'POST',
          '/api/materials/receipts/plastic-parts',
          {
            token: managerToken,
            body: {
              reference: 'PLASTIC-DRIVER-LHD',
              quantity: 20,
              deliveryDate: '2026-11-16',
              supplier: 'EPP PLASTICS',
              idempotencyKey: 'p2b_mgr_pp_receipt_01',
            },
          }
        );
        const t4StockCheck = await apiRequest(
          'GET',
          '/api/stock/plastic-parts',
          { token: managerToken }
        );
        const t4PpItem = t4StockCheck.data.items?.find(
          (i: any) => i.code === 'PLASTIC-DRIVER-LHD'
        );
        outcomes.push({
          id: 4,
          name: 'Manager Plastic Part receipt registered (201)',
          passed:
            t4.status === 201 &&
            t4.data.success === true &&
            t4.data.idempotentReplay === false &&
            t4.data.receipt?.id > 0 &&
            t4.data.receipt?.movementId > 0 &&
            t4.data.receipt?.materialCategory === 'PLASTIC_PART' &&
            t4.data.receipt?.referenceCode === 'PLASTIC-DRIVER-LHD' &&
            t4.data.receipt?.quantity === 20 &&
            t4.data.receipt?.updatedStockBalance === 20 &&
            t4PpItem?.availableQuantity === 20 &&
            t4.data.receipt?.createdBy === managerUser.email,
          details: `HTTP ${t4.status}: receiptId=${t4.data.receipt?.id}, movementId=${t4.data.receipt?.movementId}, code=${t4.data.receipt?.referenceCode}, createdBy=${t4.data.receipt?.createdBy}, updatedStockBalance=${t4.data.receipt?.updatedStockBalance} PCS (verified GET /api/stock/plastic-parts=${t4PpItem?.availableQuantity} PCS)`,
        });

        // ---------------------------------------------------------------------
        // TEST 5: Invalid receipt reference
        // ---------------------------------------------------------------------
        const t5a = await apiRequest('POST', '/api/materials/receipts', {
          token: managerToken,
          body: {
            materialCategory: 'PVC',
            reference: 'UNKNOWN-PVC-999',
            quantity: 10,
            deliveryDate: '2026-11-16',
            idempotencyKey: 'p2b_bad_ref_pvc',
          },
        });
        const t5b = await apiRequest('POST', '/api/materials/receipts', {
          token: managerToken,
          body: {
            materialCategory: 'PLASTIC_PART',
            reference: 'PLASTIC-INVALID-999',
            quantity: 10,
            deliveryDate: '2026-11-16',
            idempotencyKey: 'p2b_bad_ref_pp',
          },
        });
        outcomes.push({
          id: 5,
          name: 'Invalid receipt reference rejected (404)',
          passed:
            t5a.status === 404 &&
            t5a.data.code === 'INVALID_MATERIAL_REFERENCE' &&
            t5b.status === 404 &&
            t5b.data.code === 'INVALID_MATERIAL_REFERENCE',
          details: `PVC unknown -> HTTP ${t5a.status} (${t5a.data.code}); Plastic Part unknown -> HTTP ${t5b.status} (${t5b.data.code})`,
        });

        // ---------------------------------------------------------------------
        // TEST 6: Operator wrapping
        // ---------------------------------------------------------------------
        const t6 = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1, // A1288900A01001 (BEZEL LHD DRIVER SIDE)
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 6,
            idempotencyKey: 'p2b_op_wrap_01',
          },
        });
        outcomes.push({
          id: 6,
          name: 'Operator wrapping succeeds (201)',
          passed:
            t6.status === 201 &&
            t6.data.success === true &&
            t6.data.idempotentReplay === false &&
            t6.data.wrappingOperationId > 0 &&
            t6.data.operation?.movements?.length === 3 &&
            t6.data.quantityWrapped === 6 &&
            t6.data.pvcQuantityConsumed === 6 &&
            t6.data.plasticPartQuantityConsumed === 6 &&
            t6.data.finishedProductQuantityCreated === 6 &&
            t6.data.resultingBalances?.pvcStockBalance === 19 &&
            t6.data.resultingBalances?.plasticPartStockBalance === 14 &&
            t6.data.resultingBalances?.finishedProductStockBalance === 6 &&
            t6.data.operation?.createdBy === 'op@epp.es',
          details: `HTTP ${t6.status}: opId=${t6.data.wrappingOperationId}, wrapped=6 PCS by ${t6.data.operation?.createdBy}, movements=${t6.data.operation?.movements?.length}; Balances: PVC=${t6.data.resultingBalances?.pvcStockBalance}, PLASTIC_PART=${t6.data.resultingBalances?.plasticPartStockBalance}, FINISHED_PRODUCT=${t6.data.resultingBalances?.finishedProductStockBalance}`,
        });

        // ---------------------------------------------------------------------
        // TEST 7: Manager wrapping
        // ---------------------------------------------------------------------
        const t7 = await apiRequest('POST', '/api/wrapping', {
          token: managerToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 4,
            idempotencyKey: 'p2b_mgr_wrap_01',
          },
        });
        outcomes.push({
          id: 7,
          name: 'Manager wrapping succeeds (201)',
          passed:
            t7.status === 201 &&
            t7.data.success === true &&
            t7.data.idempotentReplay === false &&
            t7.data.wrappingOperationId > 0 &&
            t7.data.operation?.movements?.length === 3 &&
            t7.data.quantityWrapped === 4 &&
            t7.data.pvcQuantityConsumed === 4 &&
            t7.data.plasticPartQuantityConsumed === 4 &&
            t7.data.finishedProductQuantityCreated === 4 &&
            t7.data.resultingBalances?.pvcStockBalance === 15 &&
            t7.data.resultingBalances?.plasticPartStockBalance === 10 &&
            t7.data.resultingBalances?.finishedProductStockBalance === 10 &&
            t7.data.operation?.createdBy === managerUser.email,
          details: `HTTP ${t7.status}: opId=${t7.data.wrappingOperationId}, wrapped=4 PCS by ${t7.data.operation?.createdBy}, movements=${t7.data.operation?.movements?.length}; Balances: PVC=${t7.data.resultingBalances?.pvcStockBalance}, PLASTIC_PART=${t7.data.resultingBalances?.plasticPartStockBalance}, FINISHED_PRODUCT=${t7.data.resultingBalances?.finishedProductStockBalance}`,
        });

        // ---------------------------------------------------------------------
        // TEST 8: Invalid wrapping combination
        // ---------------------------------------------------------------------
        const t8Drive = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1, // LHD DRIVER
            plasticPartCode: 'PLASTIC-DRIVER-RHD', // RHD DRIVER
            quantity: 2,
            idempotencyKey: 'p2b_wrap_bad_drive',
          },
        });
        const t8Side = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1, // LHD DRIVER
            plasticPartCode: 'PLASTIC-PASSENGER-LHD', // LHD PASSENGER
            quantity: 2,
            idempotencyKey: 'p2b_wrap_bad_side',
          },
        });
        outcomes.push({
          id: 8,
          name: 'Invalid wrapping combination rejected (400)',
          passed:
            t8Drive.status === 400 &&
            t8Drive.data.code === 'DRIVE_CONFIG_MISMATCH' &&
            t8Side.status === 400 &&
            t8Side.data.code === 'SIDE_MISMATCH',
          details: `Drive mismatch -> HTTP ${t8Drive.status} (${t8Drive.data.code}); Side mismatch -> HTTP ${t8Side.status} (${t8Side.data.code})`,
        });

        // ---------------------------------------------------------------------
        // TEST 9: Insufficient stock
        // ---------------------------------------------------------------------
        // Currently Product 1 PVC = 15, PLASTIC-DRIVER-LHD = 10
        const t9Pvc = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 18, // 18 > 15 PVC
            idempotencyKey: 'p2b_wrap_insuff_pvc',
          },
        });
        const t9Pp = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 12, // 12 <= 15 PVC, but 12 > 10 Plastic Part
            idempotencyKey: 'p2b_wrap_insuff_pp',
          },
        });
        outcomes.push({
          id: 9,
          name: 'Insufficient stock rejected (409)',
          passed:
            t9Pvc.status === 409 &&
            t9Pvc.data.code === 'INSUFFICIENT_PVC_STOCK' &&
            t9Pp.status === 409 &&
            t9Pp.data.code === 'INSUFFICIENT_PLASTIC_PART_STOCK',
          details: `Insufficient PVC -> HTTP ${t9Pvc.status} (${t9Pvc.data.code}); Insufficient Plastic Part -> HTTP ${t9Pp.status} (${t9Pp.data.code})`,
        });

        // ---------------------------------------------------------------------
        // TEST 10: Duplicate wrapping retry (true idempotent replay)
        // ---------------------------------------------------------------------
        const t10WrapReplay = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 6,
            idempotencyKey: 'p2b_op_wrap_01', // Exact same key & payload as Test 6
          },
        });
        const t10ReceiptReplay = await apiRequest(
          'POST',
          '/api/materials/receipts/pvc',
          {
            token: managerToken,
            body: {
              productId: 1,
              quantity: 25,
              deliveryDate: '2026-11-16',
              supplier: 'EPP NATUR PVC',
              idempotencyKey: 'p2b_mgr_pvc_receipt_01', // Exact same key & payload as Test 3
            },
          }
        );
        outcomes.push({
          id: 10,
          name: 'Duplicate retry with identical payload replays original result (200)',
          passed:
            t10WrapReplay.status === 200 &&
            t10WrapReplay.data.idempotentReplay === true &&
            t10WrapReplay.data.wrappingOperationId ===
              t6.data.wrappingOperationId &&
            t10WrapReplay.data.resultingBalances?.pvcStockBalance === 15 &&
            t10WrapReplay.data.resultingBalances?.plasticPartStockBalance ===
              10 &&
            t10WrapReplay.data.resultingBalances
              ?.finishedProductStockBalance === 10 &&
            t10ReceiptReplay.status === 200 &&
            t10ReceiptReplay.data.idempotentReplay === true &&
            t10ReceiptReplay.data.receipt?.id === t3.data.receipt?.id,
          details: `Wrapping replay -> HTTP ${t10WrapReplay.status} (idempotentReplay=${t10WrapReplay.data.idempotentReplay}, opId=${t10WrapReplay.data.wrappingOperationId}, balances unchanged); Receipt replay -> HTTP ${t10ReceiptReplay.status} (idempotentReplay=${t10ReceiptReplay.data.idempotentReplay})`,
        });

        // ---------------------------------------------------------------------
        // TEST 11: Same idempotency key with different payload rejected (409)
        // ---------------------------------------------------------------------
        const preT11CountsRes = await tx.execute(sql`
          SELECT
            (SELECT COUNT(*)::int FROM wrapping_operations) AS wrap_cnt,
            (SELECT COUNT(*)::int FROM material_receipts) AS receipt_cnt
        `);
        const preT11Counts = (((preT11CountsRes as any).rows ??
          preT11CountsRes) as any[])[0];

        const t11WrapConflict = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 99, // Different quantity with existing key 'p2b_op_wrap_01'
            idempotencyKey: 'p2b_op_wrap_01',
          },
        });
        const t11ReceiptConflict = await apiRequest(
          'POST',
          '/api/materials/receipts/pvc',
          {
            token: managerToken,
            body: {
              productId: 1,
              quantity: 50, // Different quantity with existing key 'p2b_mgr_pvc_receipt_01'
              deliveryDate: '2026-11-16',
              supplier: 'EPP NATUR PVC',
              idempotencyKey: 'p2b_mgr_pvc_receipt_01',
            },
          }
        );

        const postT11CountsRes = await tx.execute(sql`
          SELECT
            (SELECT COUNT(*)::int FROM wrapping_operations) AS wrap_cnt,
            (SELECT COUNT(*)::int FROM material_receipts) AS receipt_cnt
        `);
        const postT11Counts = (((postT11CountsRes as any).rows ??
          postT11CountsRes) as any[])[0];

        outcomes.push({
          id: 11,
          name: 'Same idempotency key with different payload rejected (409)',
          passed:
            t11WrapConflict.status === 409 &&
            t11WrapConflict.data.code === 'DUPLICATE_IDEMPOTENCY_KEY' &&
            t11ReceiptConflict.status === 409 &&
            t11ReceiptConflict.data.code === 'DUPLICATE_IDEMPOTENCY_KEY' &&
            postT11Counts.wrap_cnt === preT11Counts.wrap_cnt &&
            postT11Counts.receipt_cnt === preT11Counts.receipt_cnt,
          details: `Wrapping mismatch -> HTTP ${t11WrapConflict.status} (${t11WrapConflict.data.code}, wrapRows=${postT11Counts.wrap_cnt}/${preT11Counts.wrap_cnt}); Receipt mismatch -> HTTP ${t11ReceiptConflict.status} (${t11ReceiptConflict.data.code}, receiptRows=${postT11Counts.receipt_cnt}/${preT11Counts.receipt_cnt})`,
        });

        // ---------------------------------------------------------------------
        // TEST 12: Manager inventory adjustment with reason
        // ---------------------------------------------------------------------
        const t12Pos = await apiRequest('POST', '/api/stock/inventory', {
          token: managerToken,
          body: {
            stockCategory: 'PVC',
            productId: 1,
            newQuantity: 18, // 15 -> 18 (+3)
            reason: 'Physical cycle count verification',
            idempotencyKey: 'p2b_adj_pvc_pos',
          },
        });
        const t12Neg = await apiRequest('POST', '/api/stock/inventory', {
          token: managerToken,
          body: {
            stockCategory: 'PLASTIC_PART',
            reference: 'PLASTIC-DRIVER-LHD',
            newQuantity: 8, // 10 -> 8 (-2)
            reason: 'Damaged plastic parts removed during inspection',
            idempotencyKey: 'p2b_adj_pp_neg',
          },
        });
        outcomes.push({
          id: 12,
          name: 'Manager inventory adjustment with reason succeeds (200)',
          passed:
            t12Pos.status === 200 &&
            t12Pos.data.adjustmentId > 0 &&
            t12Pos.data.movement?.movementType === 'POSITIVE_ADJUSTMENT' &&
            t12Pos.data.movement?.quantity === 3 &&
            t12Pos.data.movement?.newBalance === 18 &&
            t12Neg.status === 200 &&
            t12Neg.data.adjustmentId > 0 &&
            t12Neg.data.movement?.movementType === 'NEGATIVE_ADJUSTMENT' &&
            t12Neg.data.movement?.quantity === -2 &&
            t12Neg.data.movement?.newBalance === 8,
          details: `PVC +3 (${t12Pos.data.movement?.movementType}, adjId=${t12Pos.data.adjustmentId}); PLASTIC_PART -2 (${t12Neg.data.movement?.movementType}, adjId=${t12Neg.data.adjustmentId})`,
        });

        // ---------------------------------------------------------------------
        // TEST 13: Missing adjustment reason rejected (400)
        // ---------------------------------------------------------------------
        const t13Single = await apiRequest('POST', '/api/stock/inventory', {
          token: managerToken,
          body: {
            stockCategory: 'PVC',
            productId: 1,
            newQuantity: 20,
            reason: '   ',
            idempotencyKey: 'p2b_adj_no_reason_1',
          },
        });
        const t13Batch = await apiRequest('POST', '/api/stock/inventory', {
          token: managerToken,
          body: {
            updates: [{ productId: 1, newQuantity: 20 }],
          },
        });
        outcomes.push({
          id: 13,
          name: 'Missing adjustment reason rejected (400)',
          passed:
            t13Single.status === 400 &&
            t13Single.data.code === 'MISSING_ADJUSTMENT_REASON' &&
            t13Batch.status === 400 &&
            t13Batch.data.code === 'MISSING_ADJUSTMENT_REASON',
          details: `Single without reason -> HTTP ${t13Single.status} (${t13Single.data.code}); Batch without reason -> HTTP ${t13Batch.status} (${t13Batch.data.code})`,
        });

        // ---------------------------------------------------------------------
        // TEST 14: Operator inventory adjustment rejected (403)
        // ---------------------------------------------------------------------
        const t14 = await apiRequest('POST', '/api/stock/inventory', {
          token: operatorToken,
          body: {
            stockCategory: 'PVC',
            productId: 1,
            newQuantity: 20,
            reason: 'Operator attempting adjustment',
            idempotencyKey: 'p2b_op_adj_attempt',
          },
        });
        outcomes.push({
          id: 14,
          name: 'Operator inventory adjustment rejected (403)',
          passed:
            t14.status === 403 && t14.data.code === 'INSUFFICIENT_PERMISSIONS',
          details: `HTTP ${t14.status} (${t14.data.code}): ${t14.data.error}`,
        });

        // ---------------------------------------------------------------------
        // TEST 15: Three independent stock balance endpoints
        // ---------------------------------------------------------------------
        const t15Pvc = await apiRequest('GET', '/api/stock/pvc', {
          token: operatorToken,
        });
        const t15Pp = await apiRequest('GET', '/api/stock/plastic-parts', {
          token: operatorToken,
        });
        const t15Fp = await apiRequest('GET', '/api/stock/finished-products', {
          token: operatorToken,
        });
        const pvcP1 = t15Pvc.data.items?.find((i: any) => i.id === 1);
        const pp1 = t15Pp.data.items?.find(
          (i: any) => i.code === 'PLASTIC-DRIVER-LHD'
        );
        const fpP1 = t15Fp.data.items?.find((i: any) => i.id === 1);

        outcomes.push({
          id: 15,
          name: 'Three independent stock balance endpoints return separate category balances',
          passed:
            t15Pvc.status === 200 &&
            t15Pvc.data.stockCategory === 'PVC' &&
            t15Pvc.data.items?.length === 12 &&
            pvcP1?.availableQuantity === 18 &&
            t15Pp.status === 200 &&
            t15Pp.data.stockCategory === 'PLASTIC_PART' &&
            t15Pp.data.items?.length === 4 &&
            pp1?.availableQuantity === 8 &&
            t15Fp.status === 200 &&
            t15Fp.data.stockCategory === 'FINISHED_PRODUCT' &&
            t15Fp.data.items?.length === 12 &&
            fpP1?.availableQuantity === 10,
          details: `PVC(id=1)=${pvcP1?.availableQuantity} PCS (12 refs), PLASTIC_PART(PLASTIC-DRIVER-LHD)=${pp1?.availableQuantity} PCS (4 refs), FINISHED_PRODUCT(id=1)=${fpP1?.availableQuantity} PCS (12 refs)`,
        });

        // ---------------------------------------------------------------------
        // TEST 16: Stock movement history filters
        // ---------------------------------------------------------------------
        const movAll = await apiRequest('GET', '/api/stock/movements?limit=300', {
          token: managerToken,
        });
        const movPvc = await apiRequest(
          'GET',
          '/api/stock/movements?stockCategory=PVC',
          { token: managerToken }
        );
        const movWrapping = await apiRequest(
          'GET',
          '/api/stock/movements?transactionType=WRAPPING',
          { token: managerToken }
        );
        const movReceipts = await apiRequest(
          'GET',
          '/api/stock/movements?transactionType=RECEIPT',
          { token: managerToken }
        );
        const movAdjustments = await apiRequest(
          'GET',
          '/api/stock/movements?transactionType=ADJUSTMENT',
          { token: managerToken }
        );
        const movByRef = await apiRequest(
          'GET',
          '/api/stock/movements?reference=PLASTIC-DRIVER-LHD',
          { token: managerToken }
        );
        const movByDate = await apiRequest(
          'GET',
          '/api/stock/movements?fromDate=2026-01-01&toDate=2026-12-31',
          { token: managerToken }
        );

        const typesInAll = new Set(
          (movAll.data.movements || []).map((m: any) => m.movementType)
        );
        outcomes.push({
          id: 16,
          name: 'Stock movement history filters work across category, reference, movementType, transactionType, and date range',
          passed:
            movAll.status === 200 &&
            typesInAll.has('PVC_RECEIPT') &&
            typesInAll.has('PLASTIC_PART_RECEIPT') &&
            typesInAll.has('PVC_CONSUMPTION') &&
            typesInAll.has('PLASTIC_PART_CONSUMPTION') &&
            typesInAll.has('FINISHED_PRODUCT_CREATION') &&
            typesInAll.has('POSITIVE_ADJUSTMENT') &&
            typesInAll.has('NEGATIVE_ADJUSTMENT') &&
            typesInAll.has('PRODUCTION_IN') &&
            movPvc.data.movements.every(
              (m: any) => m.stockCategory === 'PVC'
            ) &&
            movWrapping.data.movements.length === 6 && // 2 wrapping ops * 3 movements each
            movReceipts.data.movements.length === 2 &&
            movAdjustments.data.movements.length >= 2 &&
            movByRef.data.movements.every(
              (m: any) => m.referenceCode === 'PLASTIC-DRIVER-LHD'
            ) &&
            movByDate.status === 200 &&
            movByDate.data.movements.length > 0,
          details: `Total=${movAll.data.count}, PVC=${movPvc.data.count}, Wrapping=${movWrapping.data.count}, Receipts=${movReceipts.data.count}, Adjustments=${movAdjustments.data.count}, ByRef(PLASTIC-DRIVER-LHD)=${movByRef.data.count}`,
        });

        // ---------------------------------------------------------------------
        // TEST 17: Existing production registration works & QR serial unaffected
        // ---------------------------------------------------------------------
        const t17 = await apiRequest('POST', '/api/production-entries/direct', {
          token: operatorToken,
          body: {
            productId: 1,
            operatorFaceA: 'OP-A1',
            operatorFaceB: 'OP-B1',
            quantity: 1,
          },
        });
        outcomes.push({
          id: 17,
          name: 'Existing direct production registration works & QR serial unaffected by wrapping',
          passed:
            t17.status === 201 &&
            t17.data.success === true &&
            t17.data.qrRecord?.id > 77 &&
            t17.data.qrRecord?.serialNumber === 'SN-01-015' &&
            t17.data.product?.stockBalance === 11,
          details: `HTTP ${t17.status}: qrId=${t17.data.qrRecord?.id}, serial=${t17.data.qrRecord?.serialNumber} (expected SN-01-015), finishedProductStock=${t17.data.product?.stockBalance} PCS`,
        });

        // ---------------------------------------------------------------------
        // TEST 18: Existing QR generation, scanning (identify), and approval works
        // ---------------------------------------------------------------------
        const t18Gen = await apiRequest('POST', '/api/qr-codes/generate', {
          token: managerToken,
          body: { productId: 2, count: 1 },
        });
        const generatedQr = t18Gen.data.labels?.[0];
        const t18Id = await apiRequest('POST', '/api/qr/identify', {
          token: operatorToken,
          body: { qrCode: generatedQr?.uniqueToken },
        });
        const t18App = await apiRequest('POST', '/api/production-entries', {
          token: operatorToken,
          body: {
            qrToken: generatedQr?.uniqueToken,
            idempotencyKey: 'p2b_qr_approve_001',
          },
        });
        const qrUniqRes = await tx.execute(sql`
          SELECT
            COUNT(*)::int AS total_qrs,
            COUNT(DISTINCT serial_number)::int AS distinct_serials
          FROM qr_codes
        `);
        const qrUniq = (((qrUniqRes as any).rows ?? qrUniqRes) as any[])[0];

        outcomes.push({
          id: 18,
          name: 'Existing QR generation, identification, and approval workflow works',
          passed:
            t18Gen.status === 201 &&
            generatedQr?.serialNumber === 'SN-02-005' &&
            t18Id.status === 200 &&
            t18Id.data.valid === true &&
            t18App.status === 201 &&
            t18App.data.qrRecord?.status === 'USED' &&
            t18App.data.movement?.movementType === 'PRODUCTION_IN' &&
            qrUniq.total_qrs === qrUniq.distinct_serials,
          details: `Generated ${generatedQr?.serialNumber} -> Identified (valid=${t18Id.data.valid}) -> Approved (status=${t18App.data.qrRecord?.status}, newStock=${t18App.data.product?.stockBalance}, serialsUnique=${qrUniq.distinct_serials}/${qrUniq.total_qrs})`,
        });

        // ---------------------------------------------------------------------
        // TEST 19: No synthetic inventory adjustment production entries created
        // ---------------------------------------------------------------------
        const legacyCntRes = await tx.execute(sql`
          SELECT COUNT(*)::int AS cnt
          FROM stock_movements
          WHERE movement_type = 'INVENTORY_ADJUSTMENT'
        `);
        const legacyCnt = Number(
          (((legacyCntRes as any).rows ?? legacyCntRes) as any[])[0]?.cnt ?? 0
        );
        const newAdjCntRes = await tx.execute(sql`
          SELECT COUNT(*)::int AS cnt FROM inventory_adjustments
        `);
        const newAdjCnt = Number(
          (((newAdjCntRes as any).rows ?? newAdjCntRes) as any[])[0]?.cnt ?? 0
        );
        outcomes.push({
          id: 19,
          name: 'No synthetic INVENTORY_ADJUSTMENT production_entries created',
          passed: legacyCnt === 11 && newAdjCnt === 2,
          details: `production_entries(INVENTORY_ADJUSTMENT) stayed at ${legacyCnt}; inventory_adjustments=${newAdjCnt}`,
        });

        // ---------------------------------------------------------------------
        // TEST 20: API actor identity cannot be overridden by the client
        // ---------------------------------------------------------------------
        const t20Spoof = await apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 1,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 1,
            idempotencyKey: 'p2b_spoof_actor_test',
            createdBy: 'hacker@spoofed.com',
            operatorId: 'hacker@spoofed.com',
            email: 'hacker@spoofed.com',
            role: 'MANAGER',
            user: { email: 'hacker@spoofed.com', role: 'MANAGER' },
          },
        });
        outcomes.push({
          id: 20,
          name: 'API actor identity cannot be overridden by client request body',
          passed:
            t20Spoof.status === 201 &&
            t20Spoof.data.operation?.createdBy === 'op@epp.es',
          details: `Client sent createdBy='hacker@spoofed.com', recorded createdBy='${t20Spoof.data.operation?.createdBy}'`,
        });

        // Roll back the entire outer transaction so zero test rows persist
        throw new Error('__INTENTIONAL_PHASE2B_TEST_ROLLBACK__');
      });
    } catch (err: any) {
      if (err?.message !== '__INTENTIONAL_PHASE2B_TEST_ROLLBACK__') {
        throw err;
      }
    } finally {
      setDefaultTestExecutor(null);
    }

    // =========================================================================
    // PART 2: Stronger Concurrent Wrapping Test across real pool connections
    // =========================================================================
    // Setup on Product 5 (A1288900A00101 - BEZEL LHD DRIVER SIDE, initial stock 0)
    // and Plastic Part PLASTIC-DRIVER-LHD (initial stock 0):
    // - Initial PVC: 10
    // - Initial matching Plastic Part: 10
    // - Two simultaneous HTTP requests, each requesting quantity 7
    // - Exactly one request must succeed (201), the other must fail (409)
    // - Final PVC: 3, Final Plastic Part: 3, Finished Product increase: +7
    const concKeys = {
      pvcReceipt: 'p2b_conc_seed_pvc_10',
      ppReceipt: 'p2b_conc_seed_pp_10',
      wrapA: 'p2b_conc_wrap_req_A',
      wrapB: 'p2b_conc_wrap_req_B',
    };

    try {
      const fpBeforeRes = await apiRequest(
        'GET',
        '/api/stock/finished-products',
        { token: managerToken }
      );
      const fpProd5Before =
        fpBeforeRes.data.items?.find((i: any) => i.id === 5)
          ?.availableQuantity ?? 0;

      // Seed 10 PVC (Product 5) and 10 Plastic Part (PLASTIC-DRIVER-LHD)
      const seedPvc = await apiRequest('POST', '/api/materials/receipts/pvc', {
        token: managerToken,
        body: {
          productId: 5,
          quantity: 10,
          deliveryDate: '2026-11-16',
          supplier: 'CONCURRENT TEST SUPPLIER',
          idempotencyKey: concKeys.pvcReceipt,
        },
      });
      const seedPp = await apiRequest(
        'POST',
        '/api/materials/receipts/plastic-parts',
        {
          token: managerToken,
          body: {
            reference: 'PLASTIC-DRIVER-LHD',
            quantity: 10,
            deliveryDate: '2026-11-16',
            supplier: 'CONCURRENT TEST SUPPLIER',
            idempotencyKey: concKeys.ppReceipt,
          },
        }
      );

      if (seedPvc.status !== 201 || seedPp.status !== 201) {
        throw new Error(
          `Failed to seed concurrent test stock: PVC=${seedPvc.status}, PP=${seedPp.status}`
        );
      }

      // Fire two simultaneous wrapping requests, each requesting quantity 7
      const [wrapResA, wrapResB] = await Promise.all([
        apiRequest('POST', '/api/wrapping', {
          token: operatorToken,
          body: {
            productId: 5,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 7,
            idempotencyKey: concKeys.wrapA,
          },
        }),
        apiRequest('POST', '/api/wrapping', {
          token: managerToken,
          body: {
            productId: 5,
            plasticPartCode: 'PLASTIC-DRIVER-LHD',
            quantity: 7,
            idempotencyKey: concKeys.wrapB,
          },
        }),
      ]);

      const statuses = [wrapResA.status, wrapResB.status].sort();
      const winner = wrapResA.status === 201 ? wrapResA : wrapResB;
      const loser = wrapResA.status === 201 ? wrapResB : wrapResA;

      const [pvcAfterRes, ppAfterRes, fpAfterRes] = await Promise.all([
        apiRequest('GET', '/api/stock/pvc', { token: managerToken }),
        apiRequest('GET', '/api/stock/plastic-parts', { token: managerToken }),
        apiRequest('GET', '/api/stock/finished-products', {
          token: managerToken,
        }),
      ]);

      const finalPvc = pvcAfterRes.data.items?.find(
        (i: any) => i.id === 5
      )?.availableQuantity;
      const finalPp = ppAfterRes.data.items?.find(
        (i: any) => i.code === 'PLASTIC-DRIVER-LHD'
      )?.availableQuantity;
      const finalFp = fpAfterRes.data.items?.find(
        (i: any) => i.id === 5
      )?.availableQuantity;
      const fpIncrease = finalFp - fpProd5Before;

      outcomes.push({
        id: '21 (Concurrent Wrapping)',
        name: 'Simultaneous 2x7 wrapping against 10 PVC & 10 Plastic Part',
        passed:
          statuses[0] === 201 &&
          statuses[1] === 409 &&
          winner.status === 201 &&
          loser.status === 409 &&
          (loser.data.code === 'INSUFFICIENT_PVC_STOCK' ||
            loser.data.code === 'INSUFFICIENT_PLASTIC_PART_STOCK') &&
          finalPvc === 3 &&
          finalPp === 3 &&
          fpIncrease === 7 &&
          winner.data.quantityWrapped === 7,
        details: `Statuses=[${wrapResA.status}, ${wrapResB.status}], WinnerStatus=${winner.status}, LoserStatus=${loser.status} (${loser.data.code}), Final PVC=${finalPvc}, Final PlasticPart=${finalPp}, FinishedProduct Increase=+${fpIncrease}`,
      });
    } finally {
      // Clean up the temporary concurrent test rows so zero test data remains in the live database
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          DELETE FROM stock_movements
          WHERE wrapping_id IN (
            SELECT id FROM wrapping_operations
            WHERE idempotency_key IN (${concKeys.wrapA}, ${concKeys.wrapB})
          )
          OR receipt_id IN (
            SELECT id FROM material_receipts
            WHERE idempotency_key IN (${concKeys.pvcReceipt}, ${concKeys.ppReceipt})
          )
        `);
        await tx.execute(sql`
          DELETE FROM wrapping_operations
          WHERE idempotency_key IN (${concKeys.wrapA}, ${concKeys.wrapB})
        `);
        await tx.execute(sql`
          DELETE FROM material_receipts
          WHERE idempotency_key IN (${concKeys.pvcReceipt}, ${concKeys.ppReceipt})
        `);
      });
    }
  } finally {
    await restoreSequenceStates(seqClient, initialSequences);
    finalSequences = await captureSequenceStates(seqClient);
    await seqClient.end();
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const afterCounts = await getLiveSnapshotCounts(db);
  const countsIdentical =
    JSON.stringify(beforeCounts) === JSON.stringify(afterCounts);
  const sequencesIdentical =
    JSON.stringify(initialSequences) === JSON.stringify(finalSequences);

  if (global._postgresPool) {
    await global._postgresPool.end();
  }

  console.log('\n=== PHASE 2B AUTOMATED API TEST RESULTS ===');
  for (const o of outcomes) {
    console.log(
      `[${o.passed ? 'PASS' : 'FAIL'}] Test ${o.id}: ${o.name}\n       -> ${o.details}`
    );
  }
  console.log('\nPost-Test Isolated DB Counts:', JSON.stringify(afterCounts));
  console.log('Before/After Isolated Dataset 100% Identical:', countsIdentical);
  console.log('Post-Test Restored Sequence States:', JSON.stringify(finalSequences));
  console.log('Before/After Sequence States 100% Identical:', sequencesIdentical);

  const failed = outcomes.filter((o) => !o.passed);
  if (failed.length > 0 || !countsIdentical) {
    console.error('SOME PHASE 2B TESTS FAILED:', failed);
    process.exit(1);
  }
  console.log(
    '\nALL PHASE 2B TESTS (20 API TESTS + CONCURRENT WRAPPING TEST) PASSED IN ISOLATED DB WITH ZERO RESIDUAL TEST DATA!'
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error in Phase 2B API test suite:', err);
  process.exit(1);
});
