import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const { Client } = pg;

export const ISOLATED_TEST_DB_NAME = 'pomos_test_phase2b_db';
const LIVE_DEV_DB_NAME = 'cloud_sql_development_database';

function assertSafeTestDatabaseName(dbName: string) {
  if (
    !dbName ||
    dbName === LIVE_DEV_DB_NAME ||
    dbName === 'postgres' ||
    dbName !== ISOLATED_TEST_DB_NAME
  ) {
    throw new Error(
      `SAFETY ABORT: Refusing to run isolated test setup on database "${dbName}". Allowed target is strictly "${ISOLATED_TEST_DB_NAME}".`
    );
  }
}

export async function provisionIsolatedTestDatabase(): Promise<{
  databaseName: string;
  tableCounts: Record<string, number>;
  constraintCount: number;
  indexCount: number;
}> {
  assertSafeTestDatabaseName(ISOLATED_TEST_DB_NAME);

  const adminUser = process.env.SQL_ADMIN_USER || process.env.SQL_USER;
  const adminPassword = process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD;
  const appUser = process.env.SQL_USER || 'ai_studio_app_user';

  // 1. Connect to maintenance database (`postgres`) as SQL_ADMIN_USER to create fresh disposable DB
  const adminClient = new Client({
    host: process.env.SQL_HOST,
    user: adminUser,
    password: adminPassword,
    database: 'postgres',
  });

  await adminClient.connect();
  try {
    const dbCheck = await adminClient.query('SELECT current_database() AS db');
    if (dbCheck.rows[0]?.db === LIVE_DEV_DB_NAME) {
      throw new Error('SAFETY ABORT: Admin client unexpectedly connected to live database.');
    }

    // Terminate any lingering connections to pomos_test_phase2b_db if it exists from an old run
    await adminClient.query(
      `
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = $1 AND pid <> pg_backend_pid()
      `,
      [ISOLATED_TEST_DB_NAME]
    );

    await adminClient.query(`DROP DATABASE IF EXISTS "${ISOLATED_TEST_DB_NAME}"`);
    await adminClient.query(`CREATE DATABASE "${ISOLATED_TEST_DB_NAME}"`);
  } finally {
    await adminClient.end();
  }

  // 2. Connect exclusively to the newly created isolated database `pomos_test_phase2b_db` as SQL_ADMIN_USER
  const testClient = new Client({
    host: process.env.SQL_HOST,
    user: adminUser,
    password: adminPassword,
    database: ISOLATED_TEST_DB_NAME,
  });

  await testClient.connect();
  try {
    const currentDbRes = await testClient.query('SELECT current_database() AS db');
    const connectedDb = currentDbRes.rows[0]?.db;
    assertSafeTestDatabaseName(connectedDb);

    // 3. Create base POMOS schema (pre-Phase 1 tables, sequences, FKs, unique constraints, and indexes)
    await testClient.query(`
      BEGIN;

      CREATE TABLE "users" (
        "id" serial PRIMARY KEY NOT NULL,
        "uid" text NOT NULL CONSTRAINT "users_uid_unique" UNIQUE,
        "email" text NOT NULL,
        "role" text DEFAULT 'OPERATOR'::text NOT NULL,
        "created_at" timestamp DEFAULT now() NOT NULL,
        "password_hash" text
      );

      CREATE TABLE "products" (
        "id" serial PRIMARY KEY NOT NULL,
        "reference" text NOT NULL CONSTRAINT "products_reference_unique" UNIQUE,
        "denomination" text NOT NULL,
        "color" text NOT NULL,
        "image_url" text NOT NULL,
        "is_active" boolean DEFAULT true NOT NULL,
        "created_at" timestamp DEFAULT now() NOT NULL,
        "updated_at" timestamp DEFAULT now() NOT NULL
      );
      CREATE INDEX "idx_products_reference" ON "products" USING btree ("reference");

      CREATE TABLE "qr_codes" (
        "id" serial PRIMARY KEY NOT NULL,
        "unique_token" text NOT NULL CONSTRAINT "qr_codes_unique_token_unique" UNIQUE,
        "product_id" integer NOT NULL CONSTRAINT "qr_codes_product_id_products_id_fk" REFERENCES "products"("id"),
        "serial_number" text NOT NULL CONSTRAINT "qr_codes_serial_number_unique" UNIQUE,
        "status" text DEFAULT 'GENERATED'::text NOT NULL,
        "created_at" timestamp DEFAULT now() NOT NULL,
        "used_at" timestamp,
        "voided_at" timestamp
      );
      CREATE INDEX "idx_qr_codes_created_at" ON "qr_codes" USING btree ("created_at");
      CREATE INDEX "idx_qr_codes_product_id" ON "qr_codes" USING btree ("product_id");
      CREATE INDEX "idx_qr_codes_status" ON "qr_codes" USING btree ("status");
      CREATE INDEX "idx_qr_codes_unique_token" ON "qr_codes" USING btree ("unique_token");

      CREATE TABLE "production_entries" (
        "id" serial PRIMARY KEY NOT NULL,
        "product_id" integer NOT NULL CONSTRAINT "production_entries_product_id_products_id_fk" REFERENCES "products"("id"),
        "qr_code" text NOT NULL CONSTRAINT "production_entries_qr_code_unique" UNIQUE,
        "idempotency_key" text NOT NULL CONSTRAINT "production_entries_idempotency_key_unique" UNIQUE,
        "quantity" integer DEFAULT 1 NOT NULL,
        "operator_id" text,
        "status" text DEFAULT 'APPROVED'::text NOT NULL,
        "qr_metadata" text,
        "created_at" timestamp DEFAULT now() NOT NULL,
        "qr_code_id" integer CONSTRAINT "production_entries_qr_code_id_qr_codes_id_fk" REFERENCES "qr_codes"("id")
      );
      CREATE INDEX "idx_production_entries_created_at" ON "production_entries" USING btree ("created_at");
      CREATE INDEX "idx_production_entries_product_id" ON "production_entries" USING btree ("product_id");
      CREATE INDEX "idx_production_entries_qr_code" ON "production_entries" USING btree ("qr_code");
      CREATE INDEX "idx_production_entries_qr_code_id" ON "production_entries" USING btree ("qr_code_id");

      CREATE TABLE "stock_movements" (
        "id" serial PRIMARY KEY NOT NULL,
        "product_id" integer NOT NULL CONSTRAINT "stock_movements_product_id_products_id_fk" REFERENCES "products"("id"),
        "movement_type" text DEFAULT 'PRODUCTION_IN'::text NOT NULL,
        "quantity" integer NOT NULL,
        "reference_transaction_id" integer NOT NULL CONSTRAINT "stock_movements_reference_transaction_id_unique" UNIQUE CONSTRAINT "stock_movements_reference_transaction_id_production_entries_id_" REFERENCES "production_entries"("id"),
        "created_by" text,
        "created_at" timestamp DEFAULT now() NOT NULL
      );
      CREATE INDEX "idx_stock_movements_created_at" ON "stock_movements" USING btree ("created_at");
      CREATE INDEX "idx_stock_movements_product_id" ON "stock_movements" USING btree ("product_id");

      COMMIT;
    `);

    // 4. Execute actual Phase 1 & Phase 1.1 Drizzle SQL migration files
    const migration1Sql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/0001_phase1_three_stock_schema.sql'),
      'utf-8'
    );
    const migration2Sql = fs.readFileSync(
      path.resolve(process.cwd(), 'drizzle/0002_phase1_1_delivery_date_type.sql'),
      'utf-8'
    );
    const migration3Sql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'drizzle/0003_warehouse_stock_and_receipt_notes.sql'
      ),
      'utf-8'
    );
    const migration4Sql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'drizzle/0004_warehouse_to_line_transfers.sql'
      ),
      'utf-8'
    );
    const migration5Sql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'drizzle/0005_production_entry_stock_consumption.sql'
      ),
      'utf-8'
    );
    const migration6Sql = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'drizzle/0006_incoming_material_batches.sql'
      ),
      'utf-8'
    );

    await testClient.query(migration1Sql);
    await testClient.query(migration2Sql);
    await testClient.query(migration3Sql);
    await testClient.query(migration4Sql);
    await testClient.query(migration5Sql);
    await testClient.query(migration6Sql);

    // Ensure explicit named unique indexes on receipt_id, adjustment_id, and transfer_id match schema.ts
    await testClient.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_receipt_id" ON "stock_movements" USING btree ("receipt_id");
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_adjustment_id" ON "stock_movements" USING btree ("adjustment_id");
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_stock_movements_transfer_id" ON "stock_movements" USING btree ("transfer_id");
    `);

    // 5. Seed baseline data from verified backup file OR strictly READ ONLY live dev snapshot
    const backupPath = path.resolve(
      process.cwd(),
      'backups/pre_phase2b_backup_20261116.json'
    );
    let tables: any;
    if (fs.existsSync(backupPath)) {
      const backupPayload = JSON.parse(fs.readFileSync(backupPath, 'utf-8'));
      tables = backupPayload.tables;
    } else {
      const roClient = new Client({
        host: process.env.SQL_HOST,
        user: adminUser,
        password: adminPassword,
        database: LIVE_DEV_DB_NAME,
      });
      await roClient.connect();
      try {
        await roClient.query('BEGIN READ ONLY');
        const uRes = await roClient.query('SELECT * FROM users ORDER BY id');
        const pRes = await roClient.query('SELECT * FROM products ORDER BY id');
        const ppRes = await roClient.query('SELECT * FROM plastic_parts ORDER BY id');
        const qRes = await roClient.query('SELECT * FROM qr_codes ORDER BY id');
        const peRes = await roClient.query('SELECT * FROM production_entries ORDER BY id');
        const mrRes = await roClient.query('SELECT * FROM material_receipts ORDER BY id');
        const mtRes = await roClient.query('SELECT * FROM material_transfers ORDER BY id');
        const smRes = await roClient.query('SELECT * FROM stock_movements ORDER BY id');
        tables = {
          users: uRes.rows,
          products: pRes.rows,
          plastic_parts: ppRes.rows,
          qr_codes: qRes.rows,
          production_entries: peRes.rows,
          material_receipts: mrRes.rows,
          material_transfers: mtRes.rows,
          stock_movements: smRes.rows,
        };
        await roClient.query('ROLLBACK');
      } finally {
        await roClient.end();
      }
    }

    await testClient.query('BEGIN');
    try {
      // Seed users (2 provisioned users: MANAGER admin@epp.es, OPERATOR op@epp.es)
      for (const u of tables.users) {
        await testClient.query(
          `INSERT INTO users (id, uid, email, role, created_at, password_hash)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [u.id, u.uid, u.email, u.role, u.created_at, u.password_hash ?? null]
        );
      }

      // Seed products (12 products)
      for (const p of tables.products) {
        await testClient.query(
          `INSERT INTO products (id, reference, denomination, color, image_url, is_active, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            p.id,
            p.reference,
            p.denomination,
            p.color,
            p.image_url,
            p.is_active,
            p.created_at,
            p.updated_at,
          ]
        );
      }

      // Synchronize plastic_parts timestamps/IDs with backup
      for (const pp of tables.plastic_parts) {
        await testClient.query(
          `INSERT INTO plastic_parts (id, code, name, drive_config, side, is_active, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (code) DO UPDATE SET
             id = EXCLUDED.id,
             name = EXCLUDED.name,
             drive_config = EXCLUDED.drive_config,
             side = EXCLUDED.side,
             is_active = EXCLUDED.is_active,
             created_at = EXCLUDED.created_at`,
          [
            pp.id,
            pp.code,
            pp.name,
            pp.drive_config,
            pp.side,
            pp.is_active,
            pp.created_at,
          ]
        );
      }

      // Seed qr_codes
      for (const q of tables.qr_codes) {
        await testClient.query(
          `INSERT INTO qr_codes (id, unique_token, product_id, serial_number, status, created_at, used_at, voided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            q.id,
            q.unique_token,
            q.product_id,
            q.serial_number,
            q.status,
            q.created_at,
            q.used_at ?? null,
            q.voided_at ?? null,
          ]
        );
      }

      // Seed production_entries
      for (const pe of tables.production_entries) {
        await testClient.query(
          `INSERT INTO production_entries (id, product_id, qr_code, idempotency_key, quantity, operator_id, status, qr_metadata, created_at, qr_code_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            pe.id,
            pe.product_id,
            pe.qr_code,
            pe.idempotency_key,
            pe.quantity,
            pe.operator_id ?? null,
            pe.status,
            pe.qr_metadata ?? null,
            pe.created_at,
            pe.qr_code_id ?? null,
          ]
        );
      }

      // Seed material_receipts if present
      for (const mr of tables.material_receipts ?? []) {
        await testClient.query(
          `INSERT INTO material_receipts (id, idempotency_key, material_category, product_id, plastic_part_id, reference_code, quantity, delivery_date, supplier, notes, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            mr.id,
            mr.idempotency_key,
            mr.material_category,
            mr.product_id ?? null,
            mr.plastic_part_id ?? null,
            mr.reference_code,
            mr.quantity,
            mr.delivery_date,
            mr.supplier ?? null,
            mr.notes ?? null,
            mr.created_by,
            mr.created_at,
          ]
        );
      }

      // Seed material_transfers if present
      for (const mt of tables.material_transfers ?? []) {
        await testClient.query(
          `INSERT INTO material_transfers (id, idempotency_key, material_category, product_id, plastic_part_id, reference_code, quantity, source_location, destination_location, notes, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            mt.id,
            mt.idempotency_key,
            mt.material_category,
            mt.product_id ?? null,
            mt.plastic_part_id ?? null,
            mt.reference_code,
            mt.quantity,
            mt.source_location ?? 'WAREHOUSE',
            mt.destination_location ?? 'PRODUCTION_LINE',
            mt.notes ?? null,
            mt.created_by,
            mt.created_at,
          ]
        );
      }

      // Seed stock_movements
      for (const sm of tables.stock_movements) {
        const inferredLocation =
          sm.stock_location ??
          (sm.stock_category === 'FINISHED_PRODUCT'
            ? 'FINISHED_GOODS'
            : 'WAREHOUSE');
        await testClient.query(
          `INSERT INTO stock_movements (id, stock_category, stock_location, source_location, destination_location, product_id, plastic_part_id, movement_type, quantity, reference_transaction_id, receipt_id, transfer_id, wrapping_id, adjustment_id, reason, created_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [
            sm.id,
            sm.stock_category,
            inferredLocation,
            sm.source_location ?? null,
            sm.destination_location ?? null,
            sm.product_id ?? null,
            sm.plastic_part_id ?? null,
            sm.movement_type,
            sm.quantity,
            sm.reference_transaction_id ?? null,
            sm.receipt_id ?? null,
            sm.transfer_id ?? null,
            sm.wrapping_id ?? null,
            sm.adjustment_id ?? null,
            sm.reason ?? null,
            sm.created_at,
            sm.created_by ?? null,
          ]
        );
      }

      // Synchronize all sequences to match max(id)
      const seqTables = [
        'users',
        'products',
        'plastic_parts',
        'qr_codes',
        'production_entries',
        'material_receipts',
        'material_transfers',
        'stock_movements',
      ];
      for (const tbl of seqTables) {
        await testClient.query(
          `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM "${tbl}"), 1), true)`,
          [tbl]
        );
      }

      await testClient.query('COMMIT');
    } catch (err) {
      await testClient.query('ROLLBACK');
      throw err;
    }

    // 6. Grant runtime permissions on pomos_test_phase2b_db to application role (ai_studio_app_user)
    await testClient.query(`
      GRANT CONNECT, TEMPORARY ON DATABASE "${ISOLATED_TEST_DB_NAME}" TO "${appUser}";
      GRANT USAGE ON SCHEMA public TO "${appUser}";
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${appUser}";
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO "${appUser}";
    `);

    // 7. Verify isolated database counts, constraints, and indexes USING the runtime application role (SQL_USER)
    const appVerifyClient = new Client({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: ISOLATED_TEST_DB_NAME,
    });
    await appVerifyClient.connect();
    try {
      const countsRes = await appVerifyClient.query(`
        SELECT
          current_database() AS connected_db,
          current_user AS connected_user,
          (SELECT COUNT(*)::int FROM users) AS users,
          (SELECT COUNT(*)::int FROM products) AS products,
          (SELECT COUNT(*)::int FROM plastic_parts) AS plastic_parts,
          (SELECT COUNT(*)::int FROM qr_codes) AS qr_codes,
          (SELECT COUNT(*)::int FROM production_entries) AS production_entries,
          (SELECT COUNT(*)::int FROM stock_movements) AS stock_movements,
          (SELECT COUNT(*)::int FROM material_receipts) AS material_receipts,
          (SELECT COUNT(*)::int FROM material_transfers) AS material_transfers,
          (SELECT COUNT(*)::int FROM wrapping_operations) AS wrapping_operations,
          (SELECT COUNT(*)::int FROM inventory_adjustments) AS inventory_adjustments,
          (SELECT COALESCE(SUM(quantity), 0)::int FROM stock_movements WHERE stock_category = 'FINISHED_PRODUCT') AS total_fp_stock,
          (SELECT COALESCE(SUM(CASE WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity ELSE 0 END), 0)::int FROM stock_movements WHERE stock_category = 'PVC') AS total_pvc_stock,
          (SELECT COALESCE(SUM(CASE WHEN movement_type <> 'WAREHOUSE_TO_LINE_TRANSFER' THEN quantity ELSE 0 END), 0)::int FROM stock_movements WHERE stock_category = 'PLASTIC_PART') AS total_pp_stock
      `);

      const constraintRes = await appVerifyClient.query(`
        SELECT COUNT(*)::int AS cnt
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
      `);

      const indexRes = await appVerifyClient.query(`
        SELECT COUNT(*)::int AS cnt
        FROM pg_indexes
        WHERE schemaname = 'public'
      `);

      return {
        databaseName: connectedDb,
        tableCounts: countsRes.rows[0],
        constraintCount: constraintRes.rows[0].cnt,
        indexCount: indexRes.rows[0].cnt,
      };
    } finally {
      await appVerifyClient.end();
    }
  } finally {
    await testClient.end();
  }
}

export async function dropIsolatedTestDatabase(): Promise<void> {
  assertSafeTestDatabaseName(ISOLATED_TEST_DB_NAME);
  const adminClient = new Client({
    host: process.env.SQL_HOST,
    user: process.env.SQL_ADMIN_USER || process.env.SQL_USER,
    password: process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
    database: 'postgres',
  });
  await adminClient.connect();
  try {
    await adminClient.query(
      `
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = $1 AND pid <> pg_backend_pid()
      `,
      [ISOLATED_TEST_DB_NAME]
    );
    await adminClient.query(`DROP DATABASE IF EXISTS "${ISOLATED_TEST_DB_NAME}"`);
  } finally {
    await adminClient.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  provisionIsolatedTestDatabase()
    .then((summary) => {
      console.log('Isolated Test Database Provisioned & Verified:', JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Failed to provision isolated test database:', err);
      process.exit(1);
    });
}
