import { Request, Response, NextFunction } from 'express';
import { DecodedIdToken } from 'firebase-admin/auth';
import { adminAuth } from '../lib/firebase-admin.ts';
import { verifySignedPomosToken } from '../lib/sessionToken.ts';
import { DbUserRecord, resolveProvisionedUser } from '../db/users.ts';
import { AccountRole } from '../types/index.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  authUser?: DbUserRecord;
  operatorUid?: string;
  operatorEmail?: string;
  userRole?: AccountRole;
  rawBearerToken?: string;
}

export type TokenVerifier = (token: string) => Promise<DecodedIdToken>;

const defaultTokenVerifier: TokenVerifier = async (token: string) => {
  if (token.startsWith('pomos.')) {
    return verifySignedPomosToken(token);
  }
  return await adminAuth.verifyIdToken(token);
};

/**
 * Bounded in-memory sliding-window tracker that prunes expired timestamps
 * and evicts the oldest key when `maxKeys` is reached.
 */
function recordAndCheckSlidingWindow(
  store: Map<string, number[]>,
  key: string,
  now: number,
  windowMs: number,
  maxAttempts: number,
  maxKeys: number
): boolean {
  const existing = store.get(key);
  const recent = existing ? existing.filter((ts) => now - ts < windowMs) : [];

  if (recent.length >= maxAttempts) {
    store.set(key, recent);
    return false;
  }

  if (!store.has(key) && store.size >= maxKeys) {
    // 1. Prune any keys whose timestamps have all expired
    for (const [k, timestamps] of store.entries()) {
      const active = timestamps.filter((ts) => now - ts < windowMs);
      if (active.length === 0) {
        store.delete(k);
      } else {
        store.set(k, active);
      }
    }
    // 2. If still at capacity, evict the oldest inserted key (FIFO / LRU order)
    if (store.size >= maxKeys) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) {
        store.delete(oldestKey);
      }
    }
  }

  recent.push(now);
  // Refresh insertion order
  store.delete(key);
  store.set(key, recent);
  return true;
}

/**
 * In-memory sliding-window rate limiter for login attempts.
 *
 * Security invariants:
 * - Never trusts raw `X-Forwarded-For` headers directly; relies on Express `req.ip`
 *   (which only honors proxy headers when `app.set('trust proxy', ...)` is explicitly enabled).
 * - Enforces both a per-IP limit and a per-normalized-username limit.
 * - Uses bounded `Map` instances (`maxTrackedKeys`) to prevent unbounded memory growth.
 */
export function createLoginRateLimiter(options?: {
  windowMs?: number;
  maxAttempts?: number;
  maxUsernameAttempts?: number;
  maxTrackedKeys?: number;
}) {
  const windowMs = options?.windowMs ?? 60_000;
  const maxIpAttempts = options?.maxAttempts ?? 10;
  const maxUsernameAttempts =
    options?.maxUsernameAttempts ?? Math.min(6, maxIpAttempts);
  const maxTrackedKeys = options?.maxTrackedKeys ?? 1_000;

  const attemptsByIp = new Map<string, number[]>();
  const attemptsByUsername = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction) => {
    const clientIp =
      (req.ip && req.ip.trim()) ||
      req.socket?.remoteAddress?.trim() ||
      'unknown-ip';

    const rawUsername =
      typeof req.body?.username === 'string' ? req.body.username : '';
    const normalizedUsername = rawUsername.trim().toLowerCase().slice(0, 128);

    const now = Date.now();

    const ipAllowed = recordAndCheckSlidingWindow(
      attemptsByIp,
      clientIp,
      now,
      windowMs,
      maxIpAttempts,
      maxTrackedKeys
    );

    const usernameAllowed = normalizedUsername
      ? recordAndCheckSlidingWindow(
          attemptsByUsername,
          normalizedUsername,
          now,
          windowMs,
          maxUsernameAttempts,
          maxTrackedKeys
        )
      : true;

    if (!ipAllowed || !usernameAllowed) {
      res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({
        error: 'Too many sign-in attempts. Please wait a minute and try again.',
        code: 'RATE_LIMITED',
      });
    }

    return next();
  };
}

/**
 * Bounded sliding-window rate limiter for authenticated state-changing API routes.
 * High enough for rapid barcode/QR factory scanning (120 writes/min) while blocking abuse loops.
 */
export function createApiMutationRateLimiter(options?: {
  windowMs?: number;
  maxAttempts?: number;
  maxTrackedKeys?: number;
}) {
  const windowMs = options?.windowMs ?? 60_000;
  const maxAttempts = options?.maxAttempts ?? 120;
  const maxTrackedKeys = options?.maxTrackedKeys ?? 2_000;
  const attemptsByKey = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }
    if (req.path === '/auth/login') {
      return next();
    }

    const clientIp =
      (req.ip && req.ip.trim()) ||
      req.socket?.remoteAddress?.trim() ||
      'unknown-ip';
    const now = Date.now();

    const allowed = recordAndCheckSlidingWindow(
      attemptsByKey,
      clientIp,
      now,
      windowMs,
      maxAttempts,
      maxTrackedKeys
    );

    if (!allowed) {
      res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({
        error: 'Too many write requests. Please pause briefly and try again.',
        code: 'RATE_LIMITED',
      });
    }

    return next();
  };
}

/**
 * Factory to build authentication and role-based authorization middlewares.
 * Uses Firebase Admin SDK `verifyIdToken` by default and resolves user roles
 * strictly from pre-provisioned records in the PostgreSQL `users` table.
 */
export function createAuthMiddlewares(
  verifyToken: TokenVerifier = defaultTokenVerifier
) {
  const requireAuth = async (
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'Unauthorized: Missing authentication token.',
        code: 'MISSING_TOKEN',
      });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token || token.length > 4096) {
      return res.status(401).json({
        error: 'Unauthorized: Empty or oversized authentication token.',
        code: 'MISSING_TOKEN',
      });
    }

    let decodedToken: DecodedIdToken;
    try {
      decodedToken = await verifyToken(token);
    } catch (error: any) {
      const errCode = String(error?.code || '');
      const errMsg = String(error?.message || '');
      if (
        errCode === 'auth/id-token-expired' ||
        errMsg.toLowerCase().includes('expired')
      ) {
        return res.status(401).json({
          error:
            'Unauthorized: Session token has expired. Please sign in again.',
          code: 'TOKEN_EXPIRED',
        });
      }
      if (errCode === 'auth/id-token-revoked') {
        return res.status(401).json({
          error: 'Unauthorized: Session token has been revoked.',
          code: 'TOKEN_REVOKED',
        });
      }
      return res.status(401).json({
        error: 'Unauthorized: Invalid authentication token.',
        code: 'INVALID_TOKEN',
      });
    }

    if (!decodedToken || !decodedToken.uid || !decodedToken.email) {
      return res.status(401).json({
        error: 'Unauthorized: Verified UID and email identity are required.',
        code: 'INVALID_TOKEN',
      });
    }

    try {
      const dbUser = await resolveProvisionedUser(
        decodedToken.uid,
        decodedToken.email
      );

      if (!dbUser) {
        return res.status(403).json({
          error:
            'Forbidden: Account is not provisioned in POMOS. Automatic registration is disabled.',
          code: 'ACCOUNT_NOT_PROVISIONED',
        });
      }

      req.user = decodedToken;
      req.authUser = dbUser;
      req.operatorUid = dbUser.uid;
      req.operatorEmail = dbUser.email;
      req.userRole = dbUser.role;
      req.rawBearerToken = token;

      return next();
    } catch (dbError: any) {
      console.error('Failed to resolve user role from PostgreSQL:', dbError);
      return res.status(500).json({
        error: 'Failed to verify user account profile.',
        code: 'AUTH_DB_ERROR',
      });
    }
  };

  const requireOperator = async (
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ) => {
    await requireAuth(req, res, () => {
      if (req.userRole !== 'OPERATOR' && req.userRole !== 'MANAGER') {
        return res.status(403).json({
          error: 'Forbidden: Operator or Manager permissions required.',
          code: 'INSUFFICIENT_PERMISSIONS',
        });
      }
      return next();
    });
  };

  const requireManager = async (
    req: AuthRequest,
    res: Response,
    next: NextFunction
  ) => {
    await requireAuth(req, res, () => {
      if (req.userRole !== 'MANAGER') {
        return res.status(403).json({
          error:
            'Forbidden: Manager permissions are required for this operation.',
          code: 'INSUFFICIENT_PERMISSIONS',
        });
      }
      return next();
    });
  };

  return {
    requireAuth,
    requireOperator,
    requireManager,
  };
}

const defaultMiddlewares = createAuthMiddlewares();

export const requireAuth = defaultMiddlewares.requireAuth;
export const requireOperator = defaultMiddlewares.requireOperator;
export const requireManager = defaultMiddlewares.requireManager;
