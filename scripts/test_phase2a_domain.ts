import * as dotenv from 'dotenv';
import { Client } from 'pg';
import { sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  approveQrProductionAtomically,
  DomainOperationError,
  generateUniqueQrCodesForProduct,
  getFinishedProductStock,
  getPlasticPartStock,
  getPVCStock,
  recordDirectProductionEntry,
  recordInventoryAdjustment,
  recordWrappingOperation,
  registerMaterialReceipt,
  updateStockInventoryQuantities,
} from '../src/db/repository.ts';
import { AuthenticatedDomainActor } from '../src/types/index.ts';

dotenv.config();

const MANAGER_ACTOR: AuthenticatedDomainActor = {
  uid: 'pomos-uid-amina-epp',
  email: 'amina@epp.es',
  role: 'MANAGER',
};

const OPERATOR_ACTOR: AuthenticatedDomainActor = {
  uid: 'pomos-uid-op-epp',
  email: 'op@epp.es',
  role: 'OPERATOR',
};

interface TestOutcome {
  id: number;
  name: string;
  passed: boolean;
  details: string;
}

async function expectDomainError(
  fn: () => Promise<unknown>,
  expectedCode?: string,
  expectedStatus?: number
): Promise<{
  rejected: boolean;
  code: string;
  statusCode: number;
  message: string;
}> {
  try {
    await fn();
    return {
      rejected: false,
      code: 'NONE',
      statusCode: 200,
      message: 'Expected DomainOperationError but call succeeded',
    };
  } catch (err: any) {
    if (err instanceof DomainOperationError) {
      const codeMatch = expectedCode ? err.code === expectedCode : true;
      const statusMatch = expectedStatus
        ? err.statusCode === expectedStatus
        : true;
      return {
        rejected: codeMatch && statusMatch,
        code: err.code,
        statusCode: err.statusCode,
        message: err.message,
      };
    }
    return {
      rejected: false,
      code: err?.code || 'UNEXPECTED_ERROR',
      statusCode: 500,
      message: err?.message || String(err),
    };
  }
}

async function getLiveSnapshotCounts() {
  const res = await db.execute(sql`
    SELECT
      (SELECT COUNT(*)::int FROM users) AS users_cnt,
      (SELECT COUNT(*)::int FROM products) AS products_cnt,
      (SELECT COUNT(*)::int FROM plastic_parts) AS plastic_parts_cnt,
      (SELECT COUNT(*)::int FROM qr_codes) AS qr_codes_cnt,
      (SELECT COUNT(*)::int FROM production_entries) AS production_entries_cnt,
      (SELECT COUNT(*)::int FROM production_entries WHERE status = 'INVENTORY_ADJUSTMENT') AS legacy_adj_entries_cnt,
      (SELECT COUNT(*)::int FROM stock_movements) AS stock_movements_cnt,
      (SELECT COUNT(*)::int FROM material_receipts) AS material_receipts_cnt,
      (SELECT COUNT(*)::int FROM wrapping_operations) AS wrapping_operations_cnt,
      (SELECT COUNT(*)::int FROM inventory_adjustments) AS inventory_adjustments_cnt,
      (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_movements WHERE stock_category = 'FINISHED_PRODUCT') AS total_fp_stock
  `);
  return (((res as any).rows ?? res) as any[])[0];
}

async function captureSequenceStates(client: Client) {
  const seqNames = [
    'material_receipts_id_seq',
    'wrapping_operations_id_seq',
    'inventory_adjustments_id_seq',
    'qr_codes_id_seq',
    'production_entries_id_seq',
    'stock_movements_id_seq',
  ];
  const states: Record<string, { last_value: string; is_called: boolean }> = {};
  for (const seq of seqNames) {
    const r = await client.query(`SELECT last_value, is_called FROM ${seq}`);
    states[seq] = r.rows[0];
  }
  return states;
}

async function restoreSequenceStates(
  client: Client,
  states: Record<string, { last_value: string; is_called: boolean }>
) {
  for (const [seq, st] of Object.entries(states)) {
    await client.query(`SELECT setval($1, $2, $3)`, [
      seq,
      st.last_value,
      st.is_called,
    ]);
  }
}

async function main() {
  const outcomes: TestOutcome[] = [];
  const beforeCounts = await getLiveSnapshotCounts();
  console.log('Pre-Test Live Counts:', JSON.stringify(beforeCounts));

  const seqClient = new Client({
    host: process.env.SQL_HOST,
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
  });
  await seqClient.connect();
  const initialSequences = await captureSequenceStates(seqClient);

  // Execute Tests 1..19 and 20B inside a single outer transaction that always rolls back at the end
  try {
    await db.transaction(async (tx) => {
      // =========================================================================
      // TEST 1: Valid PVC receipt
      // =========================================================================
      const pvcReceipt = await registerMaterialReceipt(
        {
          materialCategory: 'PVC',
          productId: 1, // A1288900A01001 (BEZEL LHD DRIVER SIDE)
          quantity: 20,
          deliveryDate: '2026-11-16',
          supplier: 'EPP PVC SUPPLIER',
          idempotencyKey: 'test_pvc_receipt_001',
          user: MANAGER_ACTOR,
        },
        tx
      );
      const pvcStockAfterT1 = await getPVCStock(tx);
      const fpStockAfterT1 = await getFinishedProductStock(tx);
      const p1Pvc = pvcStockAfterT1.find((p) => p.id === 1);
      const p1Fp = fpStockAfterT1.find((p) => p.id === 1);

      outcomes.push({
        id: 1,
        name: 'Valid PVC receipt',
        passed:
          pvcReceipt.materialCategory === 'PVC' &&
          pvcReceipt.productId === 1 &&
          pvcReceipt.plasticPartId === null &&
          pvcReceipt.quantity === 20 &&
          pvcReceipt.deliveryDate === '2026-11-16' &&
          pvcReceipt.updatedStockBalance === 20 &&
          p1Pvc?.stockBalance === 20 &&
          p1Fp?.stockBalance === 0,
        details: `PVC balance for A1288900A01001 = ${p1Pvc?.stockBalance} PCS (Finished Product balance remained ${p1Fp?.stockBalance} PCS)`,
      });

      // =========================================================================
      // TEST 2: Valid Plastic Part receipt
      // =========================================================================
      const ppReceipt = await registerMaterialReceipt(
        {
          materialCategory: 'PLASTIC_PART',
          reference: 'PLASTIC-DRIVER-LHD',
          quantity: 15,
          deliveryDate: '2026-11-16',
          supplier: 'EPP PLASTICS',
          idempotencyKey: 'test_pp_receipt_001',
          user: MANAGER_ACTOR,
        },
        tx
      );
      const ppStockAfterT2 = await getPlasticPartStock(tx);
      const pp1 = ppStockAfterT2.find((p) => p.code === 'PLASTIC-DRIVER-LHD');

      outcomes.push({
        id: 2,
        name: 'Valid Plastic Part receipt',
        passed:
          ppReceipt.materialCategory === 'PLASTIC_PART' &&
          ppReceipt.productId === null &&
          ppReceipt.referenceCode === 'PLASTIC-DRIVER-LHD' &&
          ppReceipt.quantity === 15 &&
          ppReceipt.updatedStockBalance === 15 &&
          pp1?.stockBalance === 15,
        details: `Plastic Part balance for PLASTIC-DRIVER-LHD = ${pp1?.stockBalance} PCS`,
      });

      // =========================================================================
      // TEST 3: Invalid material reference
      // =========================================================================
      const badPvcRef = await expectDomainError(
        () =>
          registerMaterialReceipt(
            {
              materialCategory: 'PVC',
              reference: 'NONEXISTENT-REF-999',
              quantity: 10,
              deliveryDate: '2026-11-16',
              idempotencyKey: 'test_bad_ref_1',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'INVALID_MATERIAL_REFERENCE',
        404
      );
      const badPpRef = await expectDomainError(
        () =>
          registerMaterialReceipt(
            {
              materialCategory: 'PLASTIC_PART',
              reference: 'PLASTIC-UNKNOWN-VARIANT',
              quantity: 10,
              deliveryDate: '2026-11-16',
              idempotencyKey: 'test_bad_ref_2',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'INVALID_MATERIAL_REFERENCE',
        404
      );
      outcomes.push({
        id: 3,
        name: 'Invalid material reference rejected',
        passed: badPvcRef.rejected && badPpRef.rejected,
        details: `Invalid PVC ref -> ${badPvcRef.code} (${badPvcRef.statusCode}); Invalid Plastic Part ref -> ${badPpRef.code} (${badPpRef.statusCode})`,
      });

      // =========================================================================
      // TEST 4: Duplicate receipt idempotency key
      // =========================================================================
      const dupReceipt = await expectDomainError(
        () =>
          registerMaterialReceipt(
            {
              materialCategory: 'PVC',
              productId: 1,
              quantity: 20,
              deliveryDate: '2026-11-16',
              idempotencyKey: 'test_pvc_receipt_001',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'DUPLICATE_IDEMPOTENCY_KEY',
        409
      );
      const pvcStockAfterT4 = await getPVCStock(tx);
      outcomes.push({
        id: 4,
        name: 'Duplicate receipt idempotency key rejected',
        passed:
          dupReceipt.rejected &&
          pvcStockAfterT4.find((p) => p.id === 1)?.stockBalance === 20,
        details: `Rejected with ${dupReceipt.code} (${dupReceipt.statusCode}); PVC balance unchanged at 20 PCS`,
      });

      // =========================================================================
      // TEST 5: Valid wrapping operation
      // =========================================================================
      const wrapOp = await recordWrappingOperation(
        {
          productId: 1, // A1288900A01001 (BEZEL LHD DRIVER SIDE)
          plasticPartCode: 'PLASTIC-DRIVER-LHD',
          quantity: 5,
          idempotencyKey: 'test_wrap_001',
          user: MANAGER_ACTOR,
        },
        tx
      );
      outcomes.push({
        id: 5,
        name: 'Valid wrapping operation (1 PVC + 1 Plastic Part = 1 Finished Product)',
        passed:
          wrapOp.quantity === 5 &&
          wrapOp.movements.length === 3 &&
          wrapOp.movements[0].movementType === 'PVC_CONSUMPTION' &&
          wrapOp.movements[0].quantity === -5 &&
          wrapOp.movements[1].movementType === 'PLASTIC_PART_CONSUMPTION' &&
          wrapOp.movements[1].quantity === -5 &&
          wrapOp.movements[2].movementType === 'FINISHED_PRODUCT_CREATION' &&
          wrapOp.movements[2].quantity === 5 &&
          wrapOp.updatedBalances.pvcStockBalance === 15 &&
          wrapOp.updatedBalances.plasticPartStockBalance === 10 &&
          wrapOp.updatedBalances.finishedProductStockBalance === 5,
        details: `Movements=${wrapOp.movements.length} (-5 PVC, -5 PLASTIC_PART, +5 FINISHED_PRODUCT); Balances: PVC=15, PLASTIC_PART=10, FINISHED_PRODUCT=5`,
      });

      // =========================================================================
      // TEST 6: Incorrect LHD/RHD combination
      // =========================================================================
      const badDriveWrap = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1, // BEZEL LHD DRIVER SIDE (LHD)
              plasticPartCode: 'PLASTIC-DRIVER-RHD', // RHD!
              quantity: 1,
              idempotencyKey: 'test_wrap_bad_drive',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'DRIVE_CONFIG_MISMATCH',
        400
      );
      outcomes.push({
        id: 6,
        name: 'Incorrect LHD/RHD combination rejected',
        passed: badDriveWrap.rejected,
        details: `Rejected with ${badDriveWrap.code} (${badDriveWrap.statusCode}): ${badDriveWrap.message}`,
      });

      // =========================================================================
      // TEST 7: Incorrect DRIVER/PASSENGER combination
      // =========================================================================
      const badSideWrap = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1, // BEZEL LHD DRIVER SIDE (DRIVER)
              plasticPartCode: 'PLASTIC-PASSENGER-LHD', // PASSENGER!
              quantity: 1,
              idempotencyKey: 'test_wrap_bad_side',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'SIDE_MISMATCH',
        400
      );
      outcomes.push({
        id: 7,
        name: 'Incorrect DRIVER/PASSENGER combination rejected',
        passed: badSideWrap.rejected,
        details: `Rejected with ${badSideWrap.code} (${badSideWrap.statusCode}): ${badSideWrap.message}`,
      });

      // =========================================================================
      // TEST 8: Insufficient PVC stock
      // =========================================================================
      // Product 1 currently has 15 PVC and PLASTIC-DRIVER-LHD has 10.
      // Requesting 18 exceeds PVC (15 < 18).
      const insuffPvc = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1,
              plasticPartCode: 'PLASTIC-DRIVER-LHD',
              quantity: 18,
              idempotencyKey: 'test_wrap_insuff_pvc',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'INSUFFICIENT_PVC_STOCK',
        409
      );
      outcomes.push({
        id: 8,
        name: 'Insufficient PVC stock rejected',
        passed: insuffPvc.rejected,
        details: `Rejected with ${insuffPvc.code} (${insuffPvc.statusCode}): ${insuffPvc.message}`,
      });

      // =========================================================================
      // TEST 9: Insufficient Plastic Part stock
      // =========================================================================
      // Product 1 has 15 PVC, PLASTIC-DRIVER-LHD has 10.
      // Requesting 12 has enough PVC (15 >= 12) but insufficient Plastic Part (10 < 12).
      const insuffPp = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1,
              plasticPartCode: 'PLASTIC-DRIVER-LHD',
              quantity: 12,
              idempotencyKey: 'test_wrap_insuff_pp',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'INSUFFICIENT_PLASTIC_PART_STOCK',
        409
      );
      outcomes.push({
        id: 9,
        name: 'Insufficient Plastic Part stock rejected',
        passed: insuffPp.rejected,
        details: `Rejected with ${insuffPp.code} (${insuffPp.statusCode}): ${insuffPp.message}`,
      });

      // =========================================================================
      // TEST 10: Wrapping transaction rollback on mid-transaction failure
      // =========================================================================
      const simFailWrap = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1,
              plasticPartCode: 'PLASTIC-DRIVER-LHD',
              quantity: 2,
              idempotencyKey: 'test_wrap_sim_fail',
              user: MANAGER_ACTOR,
              simulateFailure: true,
            },
            tx
          ),
        'SIMULATED_WRAPPING_FAILURE',
        503
      );
      const pvcAfterRollback = (await getPVCStock(tx)).find((p) => p.id === 1)
        ?.stockBalance;
      const ppAfterRollback = (await getPlasticPartStock(tx)).find(
        (p) => p.code === 'PLASTIC-DRIVER-LHD'
      )?.stockBalance;
      const fpAfterRollback = (await getFinishedProductStock(tx)).find(
        (p) => p.id === 1
      )?.stockBalance;

      outcomes.push({
        id: 10,
        name: 'Wrapping transaction rollback preserves all balances',
        passed:
          simFailWrap.rejected &&
          pvcAfterRollback === 15 &&
          ppAfterRollback === 10 &&
          fpAfterRollback === 5,
        details: `Rolled back cleanly (${simFailWrap.code}); Balances unchanged: PVC=${pvcAfterRollback}, PLASTIC_PART=${ppAfterRollback}, FINISHED_PRODUCT=${fpAfterRollback}`,
      });

      // =========================================================================
      // TEST 11: Duplicate wrapping request rejected
      // =========================================================================
      const dupWrap = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1,
              plasticPartCode: 'PLASTIC-DRIVER-LHD',
              quantity: 5,
              idempotencyKey: 'test_wrap_001',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'DUPLICATE_IDEMPOTENCY_KEY',
        409
      );
      outcomes.push({
        id: 11,
        name: 'Duplicate wrapping request rejected',
        passed: dupWrap.rejected,
        details: `Rejected with ${dupWrap.code} (${dupWrap.statusCode})`,
      });

      // =========================================================================
      // TEST 12: Positive inventory adjustment
      // =========================================================================
      const posAdj = await recordInventoryAdjustment(
        {
          stockCategory: 'PVC',
          productId: 1,
          deltaQuantity: 4,
          reason: 'Cycle count verification found +4 PVC units',
          idempotencyKey: 'test_pos_adj_001',
          user: MANAGER_ACTOR,
        },
        tx
      );
      outcomes.push({
        id: 12,
        name: 'Positive inventory adjustment',
        passed:
          posAdj.movementType === 'POSITIVE_ADJUSTMENT' &&
          posAdj.previousBalance === 15 &&
          posAdj.newBalance === 19 &&
          posAdj.deltaQuantity === 4 &&
          posAdj.reason === 'Cycle count verification found +4 PVC units',
        details: `PVC id=1 adjusted 15 -> 19 (+4) via ${posAdj.movementType} (adjustmentId=${posAdj.id})`,
      });

      // =========================================================================
      // TEST 13: Negative inventory adjustment
      // =========================================================================
      const negAdj = await recordInventoryAdjustment(
        {
          stockCategory: 'PLASTIC_PART',
          reference: 'PLASTIC-DRIVER-LHD',
          deltaQuantity: -3,
          reason: 'Damaged plastic parts scrapped during inspection',
          idempotencyKey: 'test_neg_adj_001',
          user: MANAGER_ACTOR,
        },
        tx
      );
      outcomes.push({
        id: 13,
        name: 'Negative inventory adjustment',
        passed:
          negAdj.movementType === 'NEGATIVE_ADJUSTMENT' &&
          negAdj.previousBalance === 10 &&
          negAdj.newBalance === 7 &&
          negAdj.deltaQuantity === -3,
        details: `PLASTIC-DRIVER-LHD adjusted 10 -> 7 (-3) via ${negAdj.movementType} (adjustmentId=${negAdj.id})`,
      });

      // =========================================================================
      // TEST 14: Adjustment that would cause negative stock rejected
      // =========================================================================
      const negStockAttempt = await expectDomainError(
        () =>
          recordInventoryAdjustment(
            {
              stockCategory: 'PLASTIC_PART',
              reference: 'PLASTIC-DRIVER-LHD',
              deltaQuantity: -20, // 7 - 20 = -13 < 0
              reason: 'Invalid over-deduction',
              idempotencyKey: 'test_neg_stock_fail',
              user: MANAGER_ACTOR,
            },
            tx
          ),
        'NEGATIVE_STOCK_NOT_ALLOWED',
        400
      );
      outcomes.push({
        id: 14,
        name: 'Adjustment that would cause negative stock rejected',
        passed: negStockAttempt.rejected,
        details: `Rejected with ${negStockAttempt.code} (${negStockAttempt.statusCode}): ${negStockAttempt.message}`,
      });

      // =========================================================================
      // TEST 15: Operator attempting a manager-only adjustment (and receipt)
      // =========================================================================
      const opAdjAttempt = await expectDomainError(
        () =>
          recordInventoryAdjustment(
            {
              stockCategory: 'FINISHED_PRODUCT',
              productId: 1,
              newBalance: 10,
              reason: 'Operator trying to adjust stock',
              idempotencyKey: 'test_op_adj_forbidden',
              user: OPERATOR_ACTOR,
            },
            tx
          ),
        'INSUFFICIENT_PERMISSIONS',
        403
      );
      const opBatchAdjAttempt = await expectDomainError(
        () =>
          updateStockInventoryQuantities(
            {
              updates: [{ productId: 1, newQuantity: 10 }],
              operatorId: OPERATOR_ACTOR.email,
              userRole: 'OPERATOR',
            },
            tx
          ),
        'INSUFFICIENT_PERMISSIONS',
        403
      );
      const opReceiptAttempt = await expectDomainError(
        () =>
          registerMaterialReceipt(
            {
              materialCategory: 'PVC',
              productId: 1,
              quantity: 5,
              deliveryDate: '2026-11-16',
              idempotencyKey: 'test_op_receipt_forbidden',
              user: OPERATOR_ACTOR,
            },
            tx
          ),
        'INSUFFICIENT_PERMISSIONS',
        403
      );
      outcomes.push({
        id: 15,
        name: 'Operator attempting manager-only adjustment or receipt rejected',
        passed:
          opAdjAttempt.rejected &&
          opBatchAdjAttempt.rejected &&
          opReceiptAttempt.rejected,
        details: `recordInventoryAdjustment=${opAdjAttempt.code}(${opAdjAttempt.statusCode}), updateStockInventoryQuantities=${opBatchAdjAttempt.code}(${opBatchAdjAttempt.statusCode}), registerMaterialReceipt=${opReceiptAttempt.code}(${opReceiptAttempt.statusCode})`,
      });

      // =========================================================================
      // TEST 16: Operator successfully wrapping
      // =========================================================================
      // Currently Product 1 PVC = 19, PLASTIC-DRIVER-LHD = 7, FINISHED_PRODUCT = 5
      const opWrap = await recordWrappingOperation(
        {
          productId: 1,
          plasticPartCode: 'PLASTIC-DRIVER-LHD',
          quantity: 2,
          idempotencyKey: 'test_op_wrap_001',
          user: OPERATOR_ACTOR,
        },
        tx
      );
      outcomes.push({
        id: 16,
        name: 'Operator successfully wrapping',
        passed:
          opWrap.createdBy === 'op@epp.es' &&
          opWrap.quantity === 2 &&
          opWrap.updatedBalances.pvcStockBalance === 17 &&
          opWrap.updatedBalances.plasticPartStockBalance === 5 &&
          opWrap.updatedBalances.finishedProductStockBalance === 7,
        details: `Operator ${opWrap.createdBy} wrapped 2 PCS; Balances: PVC=17, PLASTIC_PART=5, FINISHED_PRODUCT=7`,
      });

      // =========================================================================
      // TEST 17: QR serial numbering unaffected by wrapping movements
      // =========================================================================
      // Product 1 had 14 QR codes (max SN-01-014) before these tests.
      // Even though we added 2 FINISHED_PRODUCT_CREATION wrapping movements (making 16 FINISHED_PRODUCT movements),
      // the next QR code for Product 1 MUST be SN-01-015 (not SN-01-017!).
      const directProd = await recordDirectProductionEntry(
        {
          productId: 1,
          operatorFaceA: '101',
          operatorFaceB: '202',
          quantity: 1,
          operatorId: OPERATOR_ACTOR.email,
        },
        tx
      );
      outcomes.push({
        id: 17,
        name: 'QR serial numbering unaffected by wrapping movements',
        passed: directProd.qrRecord.serialNumber === 'SN-01-015',
        details: `Generated serialNumber = ${directProd.qrRecord.serialNumber} (derived strictly from qr_codes SN-01-014 + 1, ignoring wrapping movements)`,
      });

      // =========================================================================
      // TEST 18: Existing QR production workflow still works
      // =========================================================================
      const generatedQrs = await generateUniqueQrCodesForProduct(
        {
          productId: 2, // A1289200A01001 (max existing QR is SN-02-004)
          count: 1,
        },
        tx
      );
      const genQr = generatedQrs[0];
      const approvedQr = await approveQrProductionAtomically(
        {
          qrToken: genQr.uniqueToken,
          idempotencyKey: 'test_qr_approve_idemp_001',
          operatorId: OPERATOR_ACTOR.email,
        },
        tx
      );
      outcomes.push({
        id: 18,
        name: 'Existing QR production workflow still works',
        passed:
          genQr.serialNumber === 'SN-02-005' &&
          genQr.status === 'GENERATED' &&
          approvedQr.success === true &&
          approvedQr.qrRecord.status === 'USED' &&
          approvedQr.movement.movementType === 'PRODUCTION_IN' &&
          approvedQr.product.stockBalance === 3, // Pre-test 2 PCS + 1 PCS = 3 PCS
        details: `Generated ${genQr.serialNumber} (GENERATED) -> Approved (USED, +1 PCS PRODUCTION_IN, new balance=${approvedQr.product.stockBalance} PCS)`,
      });

      // =========================================================================
      // TEST 19: No new synthetic INVENTORY_ADJUSTMENT production entries
      // =========================================================================
      const batchAdjRes = await updateStockInventoryQuantities(
        {
          updates: [{ productId: 1, newQuantity: 12 }],
          operatorId: MANAGER_ACTOR.email,
          userRole: 'MANAGER',
          reason: 'Manager batch stock inventory update',
        },
        tx
      );
      const synthCheckRes = await tx.execute(sql`
        SELECT
          (SELECT COUNT(*)::int FROM production_entries WHERE status = 'INVENTORY_ADJUSTMENT') AS legacy_adj_pe_cnt,
          (SELECT COUNT(*)::int FROM inventory_adjustments) AS new_ia_cnt,
          (SELECT COUNT(*)::int FROM stock_movements WHERE adjustment_id IS NOT NULL AND reference_transaction_id IS NULL) AS new_adj_sm_cnt
      `);
      const synthRow = (((synthCheckRes as any).rows ?? synthCheckRes) as any[])[0];

      outcomes.push({
        id: 19,
        name: 'No new synthetic INVENTORY_ADJUSTMENT production entries created',
        passed:
          batchAdjRes.updatedCount === 1 &&
          Number(synthRow.legacy_adj_pe_cnt) === 11 &&
          Number(synthRow.new_ia_cnt) === 3 &&
          Number(synthRow.new_adj_sm_cnt) === 3,
        details: `legacy production_entries(INVENTORY_ADJUSTMENT) stayed at ${synthRow.legacy_adj_pe_cnt}; new inventory_adjustments=${synthRow.new_ia_cnt}, linked stock_movements=${synthRow.new_adj_sm_cnt}`,
      });

      // =========================================================================
      // TEST 20 (Part B): Concurrent wrapping requests exceeding stock
      // =========================================================================
      // Currently PLASTIC-DRIVER-LHD has 5 PCS, Product 1 PVC has 17 PCS.
      // Two wrapping operations each requesting 4 PCS of PLASTIC-DRIVER-LHD:
      // 4 + 4 = 8 > 5 -> first succeeds (leaving 1 PCS), second is rejected with INSUFFICIENT_PLASTIC_PART_STOCK.
      const wrapConcurrent1 = await recordWrappingOperation(
        {
          productId: 1,
          plasticPartCode: 'PLASTIC-DRIVER-LHD',
          quantity: 4,
          idempotencyKey: 'test_conc_wrap_1',
          user: OPERATOR_ACTOR,
        },
        tx
      );
      const wrapConcurrent2 = await expectDomainError(
        () =>
          recordWrappingOperation(
            {
              productId: 1,
              plasticPartCode: 'PLASTIC-DRIVER-LHD',
              quantity: 4,
              idempotencyKey: 'test_conc_wrap_2',
              user: OPERATOR_ACTOR,
            },
            tx
          ),
        'INSUFFICIENT_PLASTIC_PART_STOCK',
        409
      );

      // Roll back the entire outer test transaction so 0 test rows are persisted
      throw Object.assign(new Error('ROLLBACK_TEST_SUITE'), {
        wrapConcurrent1Ok:
          wrapConcurrent1.updatedBalances.plasticPartStockBalance === 1,
        wrapConcurrent2Rejected: wrapConcurrent2.rejected,
      });
    });
  } catch (err: any) {
    if (err.message !== 'ROLLBACK_TEST_SUITE') {
      throw err;
    }

    // =========================================================================
    // TEST 20 (Part A): Two separate PostgreSQL connections verifying FOR UPDATE lock serialization
    // =========================================================================
    const clientA = new Client({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
    });
    const clientB = new Client({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
    });
    await clientA.connect();
    await clientB.connect();

    let lockBlockedCode = '';
    try {
      await clientA.query('BEGIN');
      await clientB.query('BEGIN');

      // Connection A locks Product 1 and Plastic Part 1 FOR UPDATE (identical to recordWrappingOperation)
      await clientA.query(
        'SELECT id FROM products WHERE id = $1 FOR UPDATE',
        [1]
      );
      await clientA.query(
        'SELECT id FROM plastic_parts WHERE id = $1 FOR UPDATE',
        [1]
      );

      // Connection B attempts to lock Product 1 FOR UPDATE NOWAIT and must be blocked with 55P03 (lock_not_available)
      try {
        await clientB.query(
          'SELECT id FROM products WHERE id = $1 FOR UPDATE NOWAIT',
          [1]
        );
      } catch (lockErr: any) {
        lockBlockedCode = lockErr.code;
      }
    } finally {
      await clientB.query('ROLLBACK').catch(() => {});
      await clientA.query('ROLLBACK').catch(() => {});
      await clientB.end();
      await clientA.end();
    }

    outcomes.push({
      id: 20,
      name: 'Concurrent stock consumption safety (SELECT ... FOR UPDATE row locking + over-consumption prevention)',
      passed:
        lockBlockedCode === '55P03' &&
        Boolean(err.wrapConcurrent1Ok) &&
        Boolean(err.wrapConcurrent2Rejected),
      details: `Two-connection FOR UPDATE lock contention blocked concurrent locker with SQLSTATE ${lockBlockedCode} (lock_not_available); second 4-PCS wrap against 5-PCS balance rejected with INSUFFICIENT_PLASTIC_PART_STOCK`,
    });
  }

  // Restore exact sequence states so even serial sequences are 100% unchanged
  await restoreSequenceStates(seqClient, initialSequences);
  await seqClient.end();

  const afterCounts = await getLiveSnapshotCounts();
  console.log('\n=== PHASE 2A AUTOMATED TEST RESULTS (20 TESTS) ===');
  for (const o of outcomes) {
    console.log(
      `[${o.passed ? 'PASS' : 'FAIL'}] Test ${o.id}: ${o.name}\n       -> ${o.details}`
    );
  }
  console.log('\nPost-Test Live Counts:', JSON.stringify(afterCounts));

  const countsIdentical =
    JSON.stringify(beforeCounts) === JSON.stringify(afterCounts);
  console.log('Before/After Live Dataset 100% Identical:', countsIdentical);

  const failed = outcomes.filter((o) => !o.passed);
  if (failed.length > 0 || !countsIdentical) {
    console.error('Test suite failed!');
    process.exit(1);
  }
  console.log('ALL 20 PHASE 2A TESTS PASSED WITH ZERO RESIDUAL TEST DATA!');
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error in test_phase2a_domain:', err);
  process.exit(1);
});
