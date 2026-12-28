import { execSync } from 'child_process';
import * as dotenv from 'dotenv';
import { Pool } from 'pg';

dotenv.config();

async function ensureSchemaOnFreshHostedDb(): Promise<void> {
  const connectionString = (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    ''
  ).trim();

  if (!connectionString) {
    console.log(
      '[POMOS][build] DATABASE_URL / POSTGRES_URL not set; skipping automatic PostgreSQL schema check.'
    );
    return;
  }

  const disableSsl =
    (process.env.DATABASE_SSL || '').trim().toLowerCase() === 'false';
  const rejectUnauthorized =
    (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || '')
      .trim()
      .toLowerCase() !== 'false';

  let isLocal = false;
  try {
    const parsed = new URL(connectionString);
    isLocal =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1';
  } catch {
    isLocal = false;
  }

  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 15000,
    ...(isLocal || disableSsl ? {} : { ssl: { rejectUnauthorized } }),
  });

  let usersTableExists = false;
  try {
    const res = await pool.query<{ tbl: string | null }>(
      "SELECT to_regclass('public.users') AS tbl"
    );
    usersTableExists = Boolean(res.rows[0]?.tbl);
  } finally {
    await pool.end().catch(() => {});
  }

  const forcePush = process.env.POMOS_AUTO_PUSH_SCHEMA === '1';
  if (!usersTableExists || forcePush) {
    console.log(
      '[POMOS][build] Fresh PostgreSQL database detected. Pushing POMOS schema via Drizzle...'
    );
    execSync('npx drizzle-kit push --force --config=src/db/drizzle.config.ts', {
      stdio: 'inherit',
    });
    console.log('[POMOS][build] PostgreSQL schema initialized successfully.');
  } else {
    console.log(
      '[POMOS][build] Existing PostgreSQL schema detected; preserving live tables.'
    );
  }
}

async function bundleVercelApi(): Promise<void> {
  console.log('[POMOS][build] Bundling self-contained Vercel API (CJS)...');
  const { build } = await import('esbuild');
  await build({
    entryPoints: ['scripts/api-entry.ts'],
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: 'api/index.cjs',
    external: ['pg-native', 'firebase-admin', 'firebase-admin/*', 'vite'],
    define: {
      'process.env.VERCEL': '"1"',
    },
    footer: {
      js: 'if (module.exports && typeof module.exports.default === "function") { const _h = module.exports.default; _h.default = _h; module.exports = _h; }',
    },
  });
  console.log('[POMOS][build] Vercel serverless API bundled to api/index.cjs.');
}

async function main() {
  await ensureSchemaOnFreshHostedDb();
  execSync('npx vite build', { stdio: 'inherit' });
  await bundleVercelApi();
}

main().catch((err) => {
  console.error('[POMOS][build] Build failed:', err);
  process.exit(1);
});
