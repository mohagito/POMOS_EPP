import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function isTransientConnectionError(err: unknown): boolean {
  const candidates = [err, (err as any)?.cause];
  const transientCodes = new Set([
    'ECONNRESET',
    'EPIPE',
    'ETIMEDOUT',
    '57P01', // admin_shutdown
    '57P02', // crash_shutdown
    '57P03', // cannot_connect_now
    '08000', // connection_exception
    '08003', // connection_does_not_exist
    '08006', // connection_failure
  ]);

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const code = String((item as any).code || '');
    const message = String((item as any).message || '');
    if (transientCodes.has(code)) return true;
    if (
      message.includes('Connection terminated unexpectedly') ||
      message.includes('Connection terminated') ||
      message.includes('Client has encountered a connection error') ||
      message.includes('terminating connection due to administrator command')
    ) {
      return true;
    }
  }
  return false;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 15,
      // Close idle connections proactively before Cloud SQL / proxy idle cutoffs
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 5000,
    });

    global._postgresPool.on('error', (err: any) => {
      // pg.Pool automatically evicts disconnected idle clients and opens a fresh socket on next query.
      if (isTransientConnectionError(err)) {
        return;
      }
      console.warn(
        '[POMOS] Idle SQL pool client recycled:',
        err?.code ? `[${err.code}]` : '',
        err?.message || 'Connection reset'
      );
    });
  }
  return global._postgresPool;
};

const pool = createPool();

export const db = drizzle(pool, { schema });

export function warmDatabasePool(): void {
  pool.query('SELECT 1').catch(() => {
    // Non-fatal: pool will establish a fresh connection automatically on the first request
  });
}

