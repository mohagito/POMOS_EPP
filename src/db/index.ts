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

function isLocalOrSocketHost(host: string): boolean {
  const clean = host.trim().toLowerCase();
  return (
    !clean ||
    clean.startsWith('/') ||
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '::1'
  );
}

function resolveSslOption(
  isRemoteTcp: boolean,
  connectionString?: string
): false | { ca?: string; rejectUnauthorized: boolean } | undefined {
  const explicitSsl = (process.env.DATABASE_SSL || '').trim().toLowerCase();
  if (
    explicitSsl === 'false' ||
    explicitSsl === '0' ||
    explicitSsl === 'disable'
  ) {
    return undefined;
  }

  if (connectionString && /[?&]sslmode=disable\b/i.test(connectionString)) {
    return undefined;
  }

  if (!isRemoteTcp && explicitSsl !== 'true' && explicitSsl !== '1') {
    return undefined;
  }

  const caCert = (process.env.DATABASE_SSL_CA || '').trim();
  if (caCert) {
    return {
      ca: caCert.replace(/\\n/g, '\n'),
      rejectUnauthorized: true,
    };
  }

  const rejectUnauthorized =
    (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || '')
      .trim()
      .toLowerCase() !== 'false';

  return { rejectUnauthorized };
}

function buildPoolConfig() {
  const isServerless = process.env.VERCEL === '1';
  const baseOptions = {
    max: isServerless ? 5 : 15,
    // Close idle connections proactively before Cloud SQL / serverless proxy idle cutoffs
    idleTimeoutMillis: isServerless ? 10000 : 15000,
    connectionTimeoutMillis: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5000,
  };

  const connectionString = (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    ''
  ).trim();

  if (connectionString) {
    let isRemoteTcp = true;
    try {
      const parsed = new URL(connectionString);
      isRemoteTcp = !isLocalOrSocketHost(parsed.hostname);
    } catch {
      isRemoteTcp = true;
    }

    const ssl = resolveSslOption(isRemoteTcp, connectionString);
    return {
      ...baseOptions,
      connectionString,
      ...(ssl ? { ssl } : {}),
    };
  }

  const sqlHost = (process.env.SQL_HOST || '').trim();
  const sqlPortRaw = (process.env.SQL_PORT || '').trim();
  const parsedPort = sqlPortRaw ? Number(sqlPortRaw) : undefined;
  const isRemoteTcp = Boolean(sqlHost) && !isLocalOrSocketHost(sqlHost);
  const ssl = resolveSslOption(isRemoteTcp);

  return {
    ...baseOptions,
    host: sqlHost || undefined,
    ...(parsedPort && Number.isInteger(parsedPort) ? { port: parsedPort } : {}),
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
    ...(ssl ? { ssl } : {}),
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPoolConfig());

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

