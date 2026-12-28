import * as dotenv from 'dotenv';
import { performance } from 'perf_hooks';
import { sql } from 'drizzle-orm';
import QRCode from 'qrcode';
import { ISOLATED_TEST_DB_NAME } from './setup_isolated_test_db.ts';

dotenv.config();

process.env.SQL_DB_NAME = ISOLATED_TEST_DB_NAME;
process.env.POMOS_SKIP_AUTO_LISTEN = '1';
if (!process.env.POMOS_TOKEN_SECRET) {
  process.env.POMOS_TOKEN_SECRET = 'pomos_bench_secret_2026_1234567890';
}

async function main() {
  if (process.env.SQL_DB_NAME !== ISOLATED_TEST_DB_NAME) {
    throw new Error('SAFETY ABORT: Must run strictly on pomos_test_phase2b_db');
  }

  const { db } = await import('../src/db/index.ts');
  const { createApiApp } = await import('../server.ts');
  const { issueSignedPomosToken } = await import('../src/lib/sessionToken.ts');
  const { getUsers } = await import('../src/db/users.ts');
  const {
    ensureCatalogueInitialized,
    ensurePlasticPartsSeeded,
    registerMaterialReceipt,
    recordMaterialTransfer,
    recordDirectProductionEntry,
  } = await import('../src/db/repository.ts');

  const dbRes = await db.execute(sql`SELECT current_database() AS db`);
  const connectedDb = (((dbRes as any).rows ?? dbRes) as any[])[0]?.db;
  if (connectedDb !== ISOLATED_TEST_DB_NAME) {
    throw new Error(`SAFETY ABORT: Connected to ${connectedDb}`);
  }

  await ensureCatalogueInitialized();
  await ensurePlasticPartsSeeded();
  const users = await getUsers();
  const mgr = users.find((u) => u.role === 'MANAGER')!;
  const op = users.find((u) => u.role === 'OPERATOR')!;

  const seedRunId = Date.now();
  await registerMaterialReceipt({
    materialCategory: 'PVC',
    productId: 1,
    quantity: 30,
    deliveryDate: '2026-11-17',
    idempotencyKey: `bench_r_pvc_${seedRunId}`,
    user: { email: mgr.email, role: 'MANAGER' },
  });
  await registerMaterialReceipt({
    materialCategory: 'PLASTIC_PART',
    plasticPartId: 1,
    quantity: 30,
    deliveryDate: '2026-11-17',
    idempotencyKey: `bench_r_pp_${seedRunId}`,
    user: { email: mgr.email, role: 'MANAGER' },
  });
  await recordMaterialTransfer({
    materialCategory: 'PVC',
    productId: 1,
    quantity: 30,
    idempotencyKey: `bench_t_pvc_${seedRunId}`,
    user: { email: op.email, role: 'OPERATOR' },
  });
  await recordMaterialTransfer({
    materialCategory: 'PLASTIC_PART',
    plasticPartId: 1,
    quantity: 30,
    idempotencyKey: `bench_t_pp_${seedRunId}`,
    user: { email: op.email, role: 'OPERATOR' },
  });

  const token = issueSignedPomosToken({ uid: op.uid, email: op.email });
  const app = createApiApp();
  const srv = await new Promise<import('http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = srv.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Instrument pool.query at wire level to count queries & per-query DB latency inside 1 HTTP VALIDATE call
  const pool = (db as any).session.client;
  const origPoolQuery = pool.query.bind(pool);
  const queryLogs: Array<{ sql: string; ms: number }> = [];
  let captureQueries = false;

  pool.query = (...args: any[]) => {
    if (!captureQueries) return origPoolQuery(...args);
    const t0 = performance.now();
    const rawSql =
      typeof args[0] === 'string'
        ? args[0]
        : typeof args[0]?.text === 'string'
        ? args[0].text
        : 'unknown';
    const compactSql = rawSql.replace(/\s+/g, ' ').trim().slice(0, 95);
    const resOrPromise = origPoolQuery(...args);
    if (resOrPromise && typeof resOrPromise.then === 'function') {
      return resOrPromise.then(
        (val: any) => {
          queryLogs.push({
            sql: compactSql,
            ms: Number((performance.now() - t0).toFixed(2)),
          });
          return val;
        },
        (err: any) => {
          queryLogs.push({
            sql: `ERR:${compactSql}`,
            ms: Number((performance.now() - t0).toFixed(2)),
          });
          throw err;
        }
      );
    }
    return resOrPromise;
  };

  // Warm 1 call first so pool TCP connection is established
  await fetch(`${baseUrl}/api/production-entries/direct`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      productId: 1,
      operatorFaceA: 'OPA',
      operatorFaceB: 'OPB',
      quantity: 1,
      idempotencyKey: `bench_warm_${seedRunId}`,
    }),
  });

  // Measure 5 sequential HTTP VALIDATE calls (with simulated >2s operator gap on call #1 or immediate retries)
  const httpTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    if (i === 0) {
      queryLogs.length = 0;
      captureQueries = true;
    }
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/production-entries/direct`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        productId: 1,
        operatorFaceA: 'OPA',
        operatorFaceB: 'OPB',
        quantity: 1,
        idempotencyKey: `bench_call_${seedRunId}_${i}`,
      }),
    });
    const body = await res.json();
    const elapsed = performance.now() - t0;
    if (i === 0) captureQueries = false;
    if (res.status !== 201) {
      throw new Error(`Unexpected status ${res.status}: ${JSON.stringify(body)}`);
    }
    httpTimes.push(elapsed);
  }

  // Also measure direct domain transaction duration
  const txTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    await recordDirectProductionEntry({
      productId: 1,
      operatorFaceA: 'OPA',
      operatorFaceB: 'OPB',
      quantity: 1,
      operatorId: op.email,
      idempotencyKey: `bench_tx_${seedRunId}_${i}`,
    });
    txTimes.push(performance.now() - t0);
  }

  // Also measure old vs new post-validation frontend background sync cost (3 full GET stock calls vs 0)
  const tSync0 = performance.now();
  await Promise.all([
    fetch(`${baseUrl}/api/stock/finished-products`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json()),
    fetch(`${baseUrl}/api/stock/pvc`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json()),
    fetch(`${baseUrl}/api/stock/plastic-parts`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json()),
  ]);
  const fullStockRefreshMs = performance.now() - tSync0;

  // Measure QR generation CPU cost (SVG only vs SVG + canvas PNG)
  const samplePayload =
    'REF: A1288900A01001 | PART: BEZEL LHD DRIVER SIDE | COLOR: COSMIC BLUE | SN: SN-01-015 | FACE A: OPA | FACE B: OPB | DATE: 2026-11-17 12:00 | QTY: 1 PCS';
  const qrCpuTimes: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const qr = QRCode.create(samplePayload, { errorCorrectionLevel: 'M' });
    const count = qr.modules.size;
    const parts: string[] = [];
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.modules.get(r, c)) parts.push(`M${c + 1},${r + 1}h1v1h-1z`);
      }
    }
    const _svg = parts.join('');
    qrCpuTimes.push(performance.now() - t0);
  }

  const avg = (arr: number[]) =>
    arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

  console.log('=== BENCHMARK SUMMARY (pomos_test_phase2b_db) ===');
  console.log(
    `HTTP POST /api/production-entries/direct (ms): runs=[${httpTimes
      .map((x) => x.toFixed(1))
      .join(', ')}] avg=${avg(httpTimes).toFixed(1)} ms`
  );
  console.log(
    `Direct DB Transaction recordDirectProductionEntry (ms): runs=[${txTimes
      .map((x) => x.toFixed(1))
      .join(', ')}] avg=${avg(txTimes).toFixed(1)} ms`
  );
  console.log(
    `3x Full-Stock GET refresh (ms): ${fullStockRefreshMs.toFixed(1)} ms`
  );
  console.log(
    `QR Vector SVG Generation CPU (ms): avg=${avg(qrCpuTimes).toFixed(2)} ms`
  );
  console.log(`Wire DB Queries inside 1 HTTP VALIDATE (${queryLogs.length} queries):`);
  let totalSqlMs = 0;
  for (const [idx, q] of queryLogs.entries()) {
    totalSqlMs += q.ms;
    console.log(
      `  #${String(idx + 1).padStart(2, '0')} [${q.ms.toFixed(2)} ms] ${q.sql}`
    );
  }
  console.log(`Sum of DB query wire times: ${totalSqlMs.toFixed(2)} ms`);

  pool.query = origPoolQuery;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
