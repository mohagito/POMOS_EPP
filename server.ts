import express from 'express';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';
import * as dotenv from 'dotenv';
import {
  AuthRequest,
  createApiMutationRateLimiter,
  createAuthMiddlewares,
  createLoginRateLimiter,
  TokenVerifier,
} from './src/middleware/auth.ts';
import {
  approveQrProductionAtomically,
  DomainOperationError,
  findProductByReference,
  generateOneQrPerCatalogueProduct,
  generateUniqueQrCodesForProduct,
  getAllProductsWithStock,
  getFinishedProductStock,
  getPlasticPartStock,
  getPVCStock,
  getRecentProductionEntries,
  getStockMovementHistory,
  getWorkspaceSnapshot,
  identifyIncomingBatchQr,
  identifyScannedQrCode,
  listMaterialReceipts,
  listMaterialTransfers,
  listQrCodesFromDb,
  recordDirectProductionEntry,
  recordInventoryAdjustment,
  recordMaterialTransfer,
  recordWrappingOperation,
  registerMaterialReceipt,
  registerMaterialReceiptBatch,
  updateStockInventoryQuantities,
  upsertCatalogueBatch,
  voidQrCodeById,
} from './src/db/repository.ts';
import {
  AuthenticatedDomainActor,
  IncomingMaterialCategory,
  InventoryAdjustmentRecord,
  StockCategory,
  StockLocation,
  StockMovementType,
  StockTransactionType,
} from './src/types/index.ts';
import { validateCatalogueBatch } from './src/validation/productionValidation.ts';
import { resolveLoginUsernameToEmail } from './src/validation/loginMapping.ts';
import {
  invalidateResolvedUserCache,
  PinConfigError,
  verifyProvisionedUserByPin,
  verifyProvisionedUserCredentials,
} from './src/db/users.ts';
import {
  issueSignedPomosToken,
  MAX_PASSWORD_LENGTH,
  revokePomosToken,
  validateSigningSecretConfig,
  verifyDummyPasswordScryptAsync,
} from './src/lib/sessionToken.ts';
import { warmDatabasePool } from './src/db/index.ts';
import { AUTHORITATIVE_CATALOGUE } from './src/config/catalogueData.ts';

if (process.env.VERCEL !== '1') {
  dotenv.config();
}

const __filename =
  typeof import.meta !== 'undefined' &&
  typeof import.meta.url === 'string' &&
  import.meta.url.length > 0
    ? fileURLToPath(import.meta.url)
    : '';
const __dirname = __filename ? path.dirname(__filename) : process.cwd();

export interface ApiAppOptions {
  customVerifier?: TokenVerifier;
  skipSecretValidation?: boolean;
  trustProxy?: boolean | number | string;
  loginRateLimitOptions?: {
    windowMs?: number;
    maxAttempts?: number;
    maxUsernameAttempts?: number;
    maxTrackedKeys?: number;
  };
}

function resolveTrustProxySetting(
  explicitOption?: boolean | number | string
): boolean | number | string {
  if (explicitOption !== undefined) {
    return explicitOption;
  }
  const rawEnv = (process.env.POMOS_TRUST_PROXY || '').trim();
  if (!rawEnv) {
    return process.env.VERCEL === '1' ? 1 : false;
  }
  if (rawEnv === 'false' || rawEnv === '0') {
    return false;
  }
  if (rawEnv === 'true') {
    return 1;
  }
  const asNum = Number(rawEnv);
  if (Number.isInteger(asNum) && asNum >= 0) {
    return asNum;
  }
  return rawEnv;
}

/**
 * Extracts the verified actor strictly from the authentication middleware (`req.authUser`).
 * Never trusts role, email, userId, or createdBy fields supplied in the request body or query.
 */
function resolveVerifiedActor(req: AuthRequest): AuthenticatedDomainActor {
  if (!req.authUser || !req.authUser.email || !req.authUser.role) {
    throw new DomainOperationError(
      'Unauthorized: Authenticated user profile is required.',
      401,
      'UNAUTHORIZED'
    );
  }
  return {
    uid: req.authUser.uid,
    email: req.authUser.email,
    role: req.authUser.role,
  };
}

const DEFAULT_APP_URL =
  'https://ais-dev-dywquh6jafkqke5qqtyj4y-149792218147.europe-west3.run.app';
const SAFE_HOST_PATTERN = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;
const UNSAFE_BAT_CHARS = /["\r\n&|<>%^!]/;

function resolveSafeBatAppUrl(req: express.Request): string {
  const configured = (process.env.APP_URL || '').trim();
  if (configured && !UNSAFE_BAT_CHARS.test(configured)) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Fall through to validated host or safe default
    }
  }

  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    .trim();
  if (
    forwardedHost &&
    SAFE_HOST_PATTERN.test(forwardedHost) &&
    !forwardedHost.toLowerCase().startsWith('localhost') &&
    !forwardedHost.startsWith('127.') &&
    !UNSAFE_BAT_CHARS.test(forwardedHost)
  ) {
    return `https://${forwardedHost}`;
  }

  const requestHost = String(req.headers.host || '').trim();
  if (
    requestHost &&
    SAFE_HOST_PATTERN.test(requestHost) &&
    !requestHost.toLowerCase().startsWith('localhost') &&
    !requestHost.startsWith('127.') &&
    !UNSAFE_BAT_CHARS.test(requestHost)
  ) {
    return `https://${requestHost}`;
  }

  const vercelHost = (process.env.VERCEL_URL || '').trim();
  if (
    vercelHost &&
    SAFE_HOST_PATTERN.test(vercelHost) &&
    !UNSAFE_BAT_CHARS.test(vercelHost)
  ) {
    return `https://${vercelHost}`;
  }

  return DEFAULT_APP_URL;
}

function isAllowedSimulateFailure(): boolean {
  return (
    process.env.NODE_ENV !== 'production' ||
    process.env.POMOS_ALLOW_SIMULATE_FAILURE === '1'
  );
}

function sendSafeServerError(
  res: express.Response,
  logLabel: string,
  error: unknown,
  publicMessage: string,
  extra?: Record<string, unknown>
) {
  console.error(`[POMOS] ${logLabel}:`, error);
  return res.status(500).json({
    ...extra,
    error: publicMessage,
  });
}

function createSameOriginMiddleware() {
  const stateChangingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  return (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    if (!stateChangingMethods.has(req.method.toUpperCase())) {
      return next();
    }
    const rawOrigin = req.headers.origin;
    if (!rawOrigin || typeof rawOrigin !== 'string') {
      return next();
    }
    let originHost = '';
    try {
      const parsedOrigin = new URL(rawOrigin);
      if (
        parsedOrigin.protocol !== 'http:' &&
        parsedOrigin.protocol !== 'https:'
      ) {
        return res.status(403).json({
          error: 'Forbidden cross-origin request.',
          code: 'FORBIDDEN_ORIGIN',
        });
      }
      originHost = parsedOrigin.host.toLowerCase();
    } catch {
      return res.status(403).json({
        error: 'Forbidden cross-origin request.',
        code: 'FORBIDDEN_ORIGIN',
      });
    }

    const allowedHosts = new Set<string>();
    const rawHost = String(req.headers.host || '').trim().toLowerCase();
    if (rawHost) allowedHosts.add(rawHost);

    const rawForwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (rawForwardedHost) allowedHosts.add(rawForwardedHost);

    const configuredAppUrl = (process.env.APP_URL || '').trim();
    if (configuredAppUrl) {
      try {
        allowedHosts.add(new URL(configuredAppUrl).host.toLowerCase());
      } catch {
        // Ignore malformed APP_URL
      }
    }

    const vercelUrl = (process.env.VERCEL_URL || '').trim().toLowerCase();
    if (vercelUrl && SAFE_HOST_PATTERN.test(vercelUrl)) {
      allowedHosts.add(vercelUrl);
    }

    if (!allowedHosts.has(originHost)) {
      return res.status(403).json({
        error: 'Forbidden cross-origin request.',
        code: 'FORBIDDEN_ORIGIN',
      });
    }

    return next();
  };
}

export function createApiApp(
  customVerifierOrOptions?: TokenVerifier | ApiAppOptions
) {
  const options: ApiAppOptions =
    typeof customVerifierOrOptions === 'function'
      ? { customVerifier: customVerifierOrOptions }
      : customVerifierOrOptions || {};

  // Fail server initialization immediately if POMOS_TOKEN_SECRET is missing or weak
  if (!options.skipSecretValidation) {
    validateSigningSecretConfig();
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', resolveTrustProxySetting(options.trustProxy));

  // Baseline HTTP security headers (iframe-compatible: no X-Frame-Options)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Permissions-Policy',
      'camera=(self), microphone=(), geolocation=()'
    );
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (req.secure || forwardedProto === 'https') {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains'
      );
    }
    next();
  });

  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '256kb' }));

  const { requireAuth, requireOperator, requireManager } =
    createAuthMiddlewares(options.customVerifier);
  const loginRateLimiter = createLoginRateLimiter(
    options.loginRateLimitOptions ?? {
      windowMs: 60_000,
      maxAttempts: 6,
      maxUsernameAttempts: 6,
      maxTrackedKeys: 1_000,
    }
  );
  const apiMutationRateLimiter = createApiMutationRateLimiter();

  // Protect all /api responses from intermediary/browser caching and enforce same-origin + write rate limits
  app.use('/api', (_req, res, next) => {
    res.setHeader(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, private'
    );
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  app.use('/api', createSameOriginMiddleware());
  app.use('/api', apiMutationRateLimiter);

  // Direct download for the Windows Silent Auto-Print Launcher (.bat) using validated origin URL
  app.get('/POMOS-Silent-AutoPrint.bat', (req, res) => {
    const appUrl = resolveSafeBatAppUrl(req);
    const batLines = [
      '@echo off',
      'title POMOS - Silent Auto-Print Station',
      `set "APP_URL=${appUrl}"`,
      'set "PROFILE_DIR=%LOCALAPPDATA%\\POMOS_AutoPrint_Station"',
      '',
      'if exist "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" (',
      '  start "" "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Chrome" --app="%APP_URL%"',
      '  exit',
      ')',
      'if exist "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" (',
      '  start "" "%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Chrome" --app="%APP_URL%"',
      '  exit',
      ')',
      'if exist "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" (',
      '  start "" "%LocalAppData%\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Chrome" --app="%APP_URL%"',
      '  exit',
      ')',
      'if exist "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" (',
      '  start "" "%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Edge" --app="%APP_URL%"',
      '  exit',
      ')',
      'if exist "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" (',
      '  start "" "%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Edge" --app="%APP_URL%"',
      '  exit',
      ')',
      'if exist "%LocalAppData%\\Microsoft\\Edge\\Application\\msedge.exe" (',
      '  start "" "%LocalAppData%\\Microsoft\\Edge\\Application\\msedge.exe" --kiosk-printing --user-data-dir="%PROFILE_DIR%_Edge" --app="%APP_URL%"',
      '  exit',
      ')',
      'echo Could not locate Chrome or Edge in standard Windows folders.',
      'pause',
    ].join('\r\n');

    res.setHeader('Content-Type', 'application/x-bat; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="POMOS-Silent-AutoPrint.bat"'
    );
    return res.status(200).send(batLines);
  });

  // PIN & Legacy Credentials Authentication Route (Rate-Limited, Constant-Time, Optional 1-RTT Snapshot)
  app.post('/api/auth/login', loginRateLimiter, async (req, res) => {
    try {
      const hasPinField =
        typeof req.body?.pin === 'string' || typeof req.body?.pin === 'number';
      let verifiedUser: Awaited<
        ReturnType<typeof verifyProvisionedUserByPin>
      > = null;

      if (hasPinField) {
        const rawPin = String(req.body.pin ?? '');
        if (!rawPin.trim() || rawPin.length > MAX_PASSWORD_LENGTH) {
          await verifyDummyPasswordScryptAsync(
            rawPin.slice(0, MAX_PASSWORD_LENGTH)
          );
          return res.status(401).json({
            error: 'Invalid PIN. Please try again.',
            code: 'INVALID_CREDENTIALS',
          });
        }

        verifiedUser = await verifyProvisionedUserByPin(rawPin);
        if (!verifiedUser) {
          return res.status(401).json({
            error: 'Invalid PIN. Please try again.',
            code: 'INVALID_CREDENTIALS',
          });
        }
      } else {
        const rawUsername = String(req.body?.username ?? '');
        const rawPassword = String(req.body?.password ?? '');
        const mappedEmail = resolveLoginUsernameToEmail(rawUsername);

        if (
          !mappedEmail ||
          !rawPassword ||
          rawPassword.length > MAX_PASSWORD_LENGTH
        ) {
          await verifyDummyPasswordScryptAsync(
            rawPassword.slice(0, MAX_PASSWORD_LENGTH)
          );
          return res.status(401).json({
            error: 'Invalid username or password.',
            code: 'INVALID_CREDENTIALS',
          });
        }

        verifiedUser = await verifyProvisionedUserCredentials(
          mappedEmail,
          rawPassword
        );
        if (!verifiedUser) {
          return res.status(401).json({
            error: 'Invalid username or password.',
            code: 'INVALID_CREDENTIALS',
          });
        }
      }

      const token = issueSignedPomosToken({
        uid: verifiedUser.uid,
        email: verifiedUser.email,
      });

      let snapshot: Awaited<ReturnType<typeof getWorkspaceSnapshot>> | undefined;
      if (req.body?.includeSnapshot === true) {
        try {
          snapshot = await getWorkspaceSnapshot({
            isManager: verifiedUser.role === 'MANAGER',
          });
        } catch (snapshotErr) {
          console.warn(
            '[POMOS] Login succeeded, but bundled snapshot failed (client will fall back):',
            snapshotErr
          );
        }
      }

      return res.json({
        token,
        user: {
          id: verifiedUser.id,
          uid: verifiedUser.uid,
          email: verifiedUser.email,
          role: verifiedUser.role,
        },
        ...(snapshot ? { snapshot } : {}),
      });
    } catch (error: any) {
      if (error instanceof PinConfigError) {
        return res.status(500).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Login error',
        error,
        'Authentication service unavailable.',
        { code: 'AUTH_ERROR' }
      );
    }
  });

  // Immediate server-side session token revocation on sign-out
  app.post('/api/auth/logout', requireAuth, (req: AuthRequest, res) => {
    if (req.rawBearerToken) {
      revokePomosToken(req.rawBearerToken);
    }
    if (req.authUser) {
      invalidateResolvedUserCache(req.authUser.uid, req.authUser.email);
    }
    return res.json({ success: true });
  });

  // Authenticated Profile & Role Synchronization Route (Source of Truth: PostgreSQL `users` table)
  app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.authUser) {
        return res.status(401).json({
          error: 'Unauthorized: User profile not resolved.',
          code: 'UNAUTHORIZED',
        });
      }
      res.json({
        id: req.authUser.id,
        uid: req.authUser.uid,
        email: req.authUser.email,
        role: req.authUser.role,
      });
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Failed to resolve authenticated user',
        error,
        'Failed to resolve user profile.'
      );
    }
  });

  // 1. Get all catalogue products with derived stock balances (OPERATOR & MANAGER)
  app.get('/api/products', requireOperator, async (_req, res) => {
    try {
      const catalogue = await getAllProductsWithStock();
      res.json({ products: catalogue });
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Failed to fetch product catalogue',
        error,
        'Failed to load product catalogue.'
      );
    }
  });

  // 2. Lookup a single product by reference (OPERATOR & MANAGER)
  app.get(
    '/api/products/by-reference/:reference',
    requireOperator,
    async (req, res) => {
      try {
        const product = await findProductByReference(
          req.params.reference || ''
        );
        if (!product) {
          return res.status(404).json({
            error: `Reference "${req.params.reference}" not found in active catalogue.`,
            code: 'UNKNOWN_REFERENCE',
          });
        }
        res.json({ product });
      } catch (error: any) {
        return sendSafeServerError(
          res,
          'Error looking up reference',
          error,
          'Database error while verifying reference.'
        );
      }
    }
  );

  // 3. QR Code Generator: List QR codes (MANAGER ONLY)
  app.get('/api/qr-codes', requireManager, async (req, res) => {
    try {
      const productId = req.query.productId
        ? Number(req.query.productId)
        : undefined;
      const status = req.query.status ? String(req.query.status) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 100;
      const qrCodesList = await listQrCodesFromDb({
        productId,
        status,
        limit,
      });
      res.json({ qrCodes: qrCodesList });
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Failed to list QR codes',
        error,
        'Failed to load QR codes.'
      );
    }
  });

  // 4. QR Code Generator: Generate a batch of unique QR labels (MANAGER ONLY)
  app.post('/api/qr-codes/generate', requireManager, async (req, res) => {
    try {
      const { productId, count, generateAllCatalogue } = req.body || {};
      const labels = generateAllCatalogue
        ? await generateOneQrPerCatalogueProduct()
        : await generateUniqueQrCodesForProduct({
            productId: Number(productId),
            count: Number(count),
          });
      res.status(201).json({
        success: true,
        generatedCount: labels.length,
        labels,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to generate QR batch',
        error,
        'Failed to generate QR codes.'
      );
    }
  });

  // 5. QR Code Lifecycle: Void an unused QR code (MANAGER ONLY)
  app.post('/api/qr-codes/:id/void', requireManager, async (req, res) => {
    try {
      const qrId = Number(req.params.id);
      const updated = await voidQrCodeById(qrId);
      res.json({ success: true, qrRecord: updated });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to void QR code',
        error,
        'Failed to void QR code.'
      );
    }
  });

  // 6. Single-Scan Identification (OPERATOR & MANAGER)
  app.post('/api/qr/identify', requireOperator, async (req, res) => {
    try {
      const { qrCode } = req.body || {};
      const result = await identifyScannedQrCode(String(qrCode ?? ''));
      if (!result.valid) {
        const statusCode =
          result.code === 'QR_ALREADY_USED'
            ? 409
            : result.code === 'QR_NOT_FOUND'
            ? 404
            : 400;
        return res.status(statusCode).json(result);
      }
      res.json(result);
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Error identifying QR code',
        error,
        'Failed to validate QR code.',
        { valid: false, quantity: 1 }
      );
    }
  });

  // 7. Approve Production & Add +1 PCS to Stock Atomically (OPERATOR & MANAGER)
  app.post(
    '/api/production-entries',
    requireOperator,
    async (req: AuthRequest, res) => {
      try {
        const { qrToken, qrCode, idempotencyKey, simulateFailure } =
          req.body || {};
        const tokenToUse = String(qrToken || qrCode || '');
        const actor = resolveVerifiedActor(req);

        const result = await approveQrProductionAtomically({
          qrToken: tokenToUse,
          idempotencyKey: String(idempotencyKey ?? ''),
          operatorId: actor.email,
          simulateFailure: isAllowedSimulateFailure() && Boolean(simulateFailure),
        });

        res.status(result.idempotentReplay ? 200 : 201).json(result);
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to register production entry',
          error,
          'Database transaction failed. QR status and stock were not modified.',
          { code: 'TRANSACTION_FAILED' }
        );
      }
    }
  );

  // 7b. Direct Production Entry by Product Selection (OPERATOR & MANAGER)
  app.post(
    '/api/production-entries/direct',
    requireOperator,
    async (req: AuthRequest, res) => {
      try {
        const {
          productId,
          operatorFaceA,
          operatorFaceB,
          quantity,
          idempotencyKey,
          simulateFailure,
        } = req.body || {};
        const actor = resolveVerifiedActor(req);

        const result = await recordDirectProductionEntry({
          productId: Number(productId),
          operatorFaceA: String(operatorFaceA ?? ''),
          operatorFaceB: String(operatorFaceB ?? ''),
          quantity: quantity !== undefined ? Number(quantity) : 1,
          operatorId: actor.email,
          idempotencyKey:
            idempotencyKey !== undefined && idempotencyKey !== null
              ? String(idempotencyKey)
              : undefined,
          simulateFailure: isAllowedSimulateFailure() && Boolean(simulateFailure),
        });
        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          product: result.product,
          entry: result.entry,
          qrRecord: result.qrRecord,
          updatedMaterialBalances: result.updatedMaterialBalances,
        });
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to record direct production entry',
          error,
          'Failed to record production entry.'
        );
      }
    }
  );

  // 8. Get recent production entries & full traceability history (MANAGER ONLY)
  app.get('/api/production-entries', requireManager, async (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000);
      const entries = await getRecentProductionEntries(limit);
      res.json({ entries });
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Failed to fetch recent production entries',
        error,
        'Failed to load movement log.'
      );
    }
  });

  // 9. Catalogue Sync Endpoint (MANAGER ONLY)
  app.post('/api/catalogue/sync', requireManager, async (req, res) => {
    try {
      const itemsToSync = req.body?.items ?? AUTHORITATIVE_CATALOGUE;
      const validation = validateCatalogueBatch(itemsToSync);
      if (!validation.valid || !validation.normalizedItems) {
        return res.status(400).json({
          error: validation.error || 'Invalid catalogue import payload.',
          code: 'CATALOGUE_VALIDATION_ERROR',
        });
      }

      const count = await upsertCatalogueBatch(validation.normalizedItems);
      const updatedProducts = await getAllProductsWithStock();

      res.json({
        success: true,
        totalProcessed: validation.normalizedItems.length,
        insertedOrUpdated: count,
        products: updatedProducts,
      });
    } catch (error: any) {
      return sendSafeServerError(
        res,
        'Failed to sync catalogue',
        error,
        'Failed to synchronize catalogue.'
      );
    }
  });

  // 10. Stock Inventory Endpoint: Modify stock quantities with mandatory reason (MANAGER ONLY)
  const handleInventoryAdjustmentRoute = async (
    req: AuthRequest,
    res: express.Response
  ) => {
    try {
      const actor = resolveVerifiedActor(req);
      const body = req.body || {};

      // Support both batch `updates` array and single adjustment payload
      if (Array.isArray(body.updates)) {
        const topReason =
          typeof body.reason === 'string' ? body.reason.trim() : '';
        const topCategory = body.stockCategory as StockCategory | undefined;
        const normalizedUpdates = body.updates.map((u: any) => ({
          stockCategory: (u?.stockCategory ??
            topCategory ??
            'FINISHED_PRODUCT') as StockCategory,
          productId:
            u?.productId !== undefined && u?.productId !== null
              ? Number(u.productId)
              : undefined,
          plasticPartId:
            u?.plasticPartId !== undefined && u?.plasticPartId !== null
              ? Number(u.plasticPartId)
              : undefined,
          reference:
            typeof u?.reference === 'string'
              ? u.reference
              : typeof u?.code === 'string'
              ? u.code
              : undefined,
          newQuantity: Number(u?.newQuantity ?? u?.newBalance),
          reason:
            typeof u?.reason === 'string' && u.reason.trim()
              ? u.reason.trim()
              : topReason,
          idempotencyKey:
            typeof u?.idempotencyKey === 'string'
              ? u.idempotencyKey
              : undefined,
        }));

        const result = await updateStockInventoryQuantities({
          updates: normalizedUpdates,
          operatorId: actor.email,
          userRole: actor.role,
          reason: topReason,
        });

        const primaryAdjustment: InventoryAdjustmentRecord | null =
          result.adjustments[0] ?? null;

        return res.json({
          success: true,
          idempotentReplay: Boolean(primaryAdjustment?.idempotentReplay),
          updatedCount: result.updatedCount,
          adjustmentId: primaryAdjustment ? primaryAdjustment.id : null,
          adjustment: primaryAdjustment,
          movement: primaryAdjustment
            ? {
                id: primaryAdjustment.movementId,
                stockCategory: primaryAdjustment.stockCategory,
                movementType: primaryAdjustment.movementType,
                productId: primaryAdjustment.productId,
                plasticPartId: primaryAdjustment.plasticPartId,
                referenceCode: primaryAdjustment.referenceCode,
                quantity: primaryAdjustment.deltaQuantity,
                previousBalance: primaryAdjustment.previousBalance,
                newBalance: primaryAdjustment.newBalance,
                adjustmentId: primaryAdjustment.id,
                reason: primaryAdjustment.reason,
                createdBy: primaryAdjustment.createdBy,
                createdAt: primaryAdjustment.createdAt,
              }
            : null,
          adjustments: result.adjustments,
          products: result.products,
        });
      }

      // Single inventory adjustment payload
      const rawCategory = String(body.stockCategory ?? '').trim() as StockCategory;
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const rawNewBalance =
        body.newQuantity !== undefined ? body.newQuantity : body.newBalance;
      const rawDelta =
        body.deltaQuantity !== undefined ? body.deltaQuantity : undefined;
      const uniqueSuffix = `${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 7)
        .toUpperCase()}`;
      const idempotencyKey =
        typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
          ? body.idempotencyKey.trim()
          : `api_inv_adj_${uniqueSuffix}`;

      const adjustment = await recordInventoryAdjustment({
        stockCategory: rawCategory,
        productId:
          body.productId !== undefined && body.productId !== null
            ? Number(body.productId)
            : null,
        plasticPartId:
          body.plasticPartId !== undefined && body.plasticPartId !== null
            ? Number(body.plasticPartId)
            : null,
        reference:
          typeof body.reference === 'string'
            ? body.reference
            : typeof body.code === 'string'
            ? body.code
            : null,
        newBalance:
          rawNewBalance !== undefined && rawNewBalance !== null
            ? Number(rawNewBalance)
            : undefined,
        deltaQuantity:
          rawDelta !== undefined && rawDelta !== null
            ? Number(rawDelta)
            : undefined,
        reason,
        idempotencyKey,
        user: actor,
      });

      const updatedProducts = await getFinishedProductStock();

      return res.json({
        success: true,
        idempotentReplay: Boolean(adjustment.idempotentReplay),
        updatedCount: 1,
        adjustmentId: adjustment.id,
        adjustment,
        movement: {
          id: adjustment.movementId,
          stockCategory: adjustment.stockCategory,
          movementType: adjustment.movementType,
          productId: adjustment.productId,
          plasticPartId: adjustment.plasticPartId,
          referenceCode: adjustment.referenceCode,
          quantity: adjustment.deltaQuantity,
          previousBalance: adjustment.previousBalance,
          newBalance: adjustment.newBalance,
          adjustmentId: adjustment.id,
          reason: adjustment.reason,
          createdBy: adjustment.createdBy,
          createdAt: adjustment.createdAt,
        },
        adjustments: [adjustment],
        products: updatedProducts,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to update stock inventory',
        error,
        'Failed to update stock inventory.'
      );
    }
  };

  app.post('/api/stock/inventory', requireManager, handleInventoryAdjustmentRoute);
  app.post('/api/stock/adjustments', requireManager, handleInventoryAdjustmentRoute);

  // 11. Incoming Material Receipts APIs (MANAGER ONLY)
  const handleRegisterReceipt = async (
    req: AuthRequest,
    res: express.Response,
    forcedCategory?: IncomingMaterialCategory
  ) => {
    try {
      const actor = resolveVerifiedActor(req);
      const body = req.body || {};

      if (
        forcedCategory &&
        body.materialCategory &&
        String(body.materialCategory).trim().toUpperCase() !== forcedCategory
      ) {
        return res.status(400).json({
          error: `Material category mismatch: endpoint requires ${forcedCategory}.`,
          code: 'INVALID_MATERIAL_CATEGORY',
        });
      }

      const materialCategory = (forcedCategory ??
        String(body.materialCategory ?? '').trim()) as IncomingMaterialCategory;

      const receipt = await registerMaterialReceipt({
        materialCategory,
        productId:
          body.productId !== undefined && body.productId !== null
            ? Number(body.productId)
            : null,
        plasticPartId:
          body.plasticPartId !== undefined && body.plasticPartId !== null
            ? Number(body.plasticPartId)
            : null,
        reference:
          typeof body.reference === 'string'
            ? body.reference
            : typeof body.code === 'string'
            ? body.code
            : null,
        quantity: Number(body.quantity),
        deliveryDate: String(body.deliveryDate ?? ''),
        supplier:
          body.supplier !== undefined && body.supplier !== null
            ? String(body.supplier)
            : null,
        notes:
          body.notes !== undefined && body.notes !== null
            ? String(body.notes)
            : null,
        idempotencyKey: String(body.idempotencyKey ?? ''),
        user: actor,
      });

      return res.status(receipt.idempotentReplay ? 200 : 201).json({
        success: true,
        idempotentReplay: Boolean(receipt.idempotentReplay),
        receipt,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to register incoming material receipt',
        error,
        'Failed to register incoming material receipt.'
      );
    }
  };

  app.post('/api/materials/receipts', requireManager, (req: AuthRequest, res) =>
    handleRegisterReceipt(req, res)
  );
  app.post(
    '/api/materials/receipts/pvc',
    requireManager,
    (req: AuthRequest, res) => handleRegisterReceipt(req, res, 'PVC')
  );
  app.post(
    '/api/materials/receipts/plastic-parts',
    requireManager,
    (req: AuthRequest, res) => handleRegisterReceipt(req, res, 'PLASTIC_PART')
  );

  app.post(
    '/api/materials/receipts/batch',
    requireManager,
    async (req: AuthRequest, res) => {
      try {
        const actor = resolveVerifiedActor(req);
        const body = req.body || {};
        const rawItems = Array.isArray(body.items) ? body.items : [];

        const normalizedItems = rawItems.map((item: any) => ({
          materialCategory: String(
            item?.materialCategory ?? ''
          ).trim() as IncomingMaterialCategory,
          productId:
            item?.productId !== undefined && item?.productId !== null
              ? Number(item.productId)
              : null,
          plasticPartId:
            item?.plasticPartId !== undefined && item?.plasticPartId !== null
              ? Number(item.plasticPartId)
              : null,
          reference:
            typeof item?.reference === 'string'
              ? item.reference
              : typeof item?.code === 'string'
              ? item.code
              : null,
          quantity: Number(item?.quantity),
        }));

        const result = await registerMaterialReceiptBatch({
          items: normalizedItems,
          deliveryDate: String(body.deliveryDate ?? ''),
          supplier:
            body.supplier !== undefined && body.supplier !== null
              ? String(body.supplier)
              : null,
          notes:
            body.notes !== undefined && body.notes !== null
              ? String(body.notes)
              : null,
          idempotencyKey: String(body.idempotencyKey ?? ''),
          user: actor,
        });

        return res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          receipts: result.receipts,
          packages: result.packages,
          totalQuantity: result.totalQuantity,
        });
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to register batch material receipts',
          error,
          'Failed to register multi-item material receipt.'
        );
      }
    }
  );

  // 11b. Retrieve Incoming Material Receipt History (MANAGER ONLY)
  app.get(
    '/api/materials/receipts',
    requireManager,
    async (req: AuthRequest, res) => {
      try {
        resolveVerifiedActor(req);
        const materialCategory = req.query.materialCategory
          ? (String(
              req.query.materialCategory
            ).trim() as IncomingMaterialCategory)
          : undefined;
        const productId =
          req.query.productId !== undefined
            ? Number(req.query.productId)
            : undefined;
        const plasticPartId =
          req.query.plasticPartId !== undefined
            ? Number(req.query.plasticPartId)
            : undefined;
        const reference = req.query.reference
          ? String(req.query.reference)
          : undefined;
        const fromDate = req.query.fromDate
          ? String(req.query.fromDate)
          : undefined;
        const toDate = req.query.toDate ? String(req.query.toDate) : undefined;
        const limit = req.query.limit ? Number(req.query.limit) : 200;

        const receipts = await listMaterialReceipts({
          materialCategory,
          productId,
          plasticPartId,
          reference,
          fromDate,
          toDate,
          limit,
        });

        return res.json({
          receipts,
          count: receipts.length,
        });
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to retrieve material receipts',
          error,
          'Failed to retrieve material receipts.'
        );
      }
    }
  );

  // 11c. Incoming Material Batch QR Identification / Traceability (OPERATOR & MANAGER)
  const handleIdentifyIncomingBatch = async (
    rawCode: string,
    res: express.Response
  ) => {
    try {
      const result = await identifyIncomingBatchQr(rawCode);
      if (!result) {
        return res.status(404).json({
          found: false,
          code: 'INCOMING_BATCH_NOT_FOUND',
          error: `Incoming material batch QR "${String(rawCode || '').trim()}" was not found.`,
        });
      }
      return res.json(result);
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          found: false,
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to identify incoming material batch QR',
        error,
        'Failed to look up incoming batch QR.',
        { found: false }
      );
    }
  };

  app.post(
    '/api/materials/batches/identify',
    requireOperator,
    async (req: AuthRequest, res) => {
      resolveVerifiedActor(req);
      const rawCode = String(
        req.body?.batchCode ?? req.body?.qrCode ?? req.body?.code ?? ''
      );
      return handleIdentifyIncomingBatch(rawCode, res);
    }
  );

  app.get(
    '/api/materials/batches/:code',
    requireOperator,
    async (req: AuthRequest, res) => {
      resolveVerifiedActor(req);
      return handleIdentifyIncomingBatch(String(req.params.code ?? ''), res);
    }
  );

  // 12. Material Transfers (WAREHOUSE -> PRODUCTION_LINE) & Wrapping API (OPERATOR & MANAGER)
  const handleRecordMaterialTransfer = async (
    req: AuthRequest,
    res: express.Response
  ) => {
    try {
      const actor = resolveVerifiedActor(req);
      const body = req.body || {};

      const materialCategory = String(
        body.materialCategory ?? ''
      ).trim() as IncomingMaterialCategory;

      const transfer = await recordMaterialTransfer({
        materialCategory,
        productId:
          body.productId !== undefined && body.productId !== null
            ? Number(body.productId)
            : null,
        plasticPartId:
          body.plasticPartId !== undefined && body.plasticPartId !== null
            ? Number(body.plasticPartId)
            : null,
        reference:
          typeof body.reference === 'string'
            ? body.reference
            : typeof body.code === 'string'
            ? body.code
            : null,
        quantity: Number(body.quantity),
        notes:
          body.notes !== undefined && body.notes !== null
            ? String(body.notes)
            : null,
        idempotencyKey: String(body.idempotencyKey ?? ''),
        user: actor,
      });

      return res.status(transfer.idempotentReplay ? 200 : 201).json({
        success: true,
        idempotentReplay: Boolean(transfer.idempotentReplay),
        transfer,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to record material transfer',
        error,
        'Failed to record material transfer.'
      );
    }
  };

  app.post('/api/transfers', requireOperator, handleRecordMaterialTransfer);

  app.get('/api/transfers', requireOperator, async (req: AuthRequest, res) => {
    try {
      resolveVerifiedActor(req);
      const materialCategory = req.query.materialCategory
        ? (String(
            req.query.materialCategory
          ).trim() as IncomingMaterialCategory)
        : undefined;
      const productId =
        req.query.productId !== undefined
          ? Number(req.query.productId)
          : undefined;
      const plasticPartId =
        req.query.plasticPartId !== undefined
          ? Number(req.query.plasticPartId)
          : undefined;
      const reference = req.query.reference
        ? String(req.query.reference)
        : undefined;
      const fromDate = req.query.fromDate
        ? String(req.query.fromDate)
        : undefined;
      const toDate = req.query.toDate ? String(req.query.toDate) : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : 200;

      const transfers = await listMaterialTransfers({
        materialCategory,
        productId,
        plasticPartId,
        reference,
        fromDate,
        toDate,
        limit,
      });

      return res.json({
        transfers,
        count: transfers.length,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to retrieve material transfers',
        error,
        'Failed to retrieve material transfers.'
      );
    }
  });

  app.post('/api/wrapping', requireOperator, async (req: AuthRequest, res) => {
    try {
      const body = req.body || {};

      // Independent Warehouse -> Production Line transfer mode
      if (body.materialCategory !== undefined) {
        return await handleRecordMaterialTransfer(req, res);
      }

      const actor = resolveVerifiedActor(req);

      // Do not allow client to select arbitrary stock categories or movement types
      if (body.stockCategory !== undefined || body.movementType !== undefined) {
        return res.status(400).json({
          error:
            'Custom stock categories or movement types are not permitted in wrapping requests.',
          code: 'INVALID_WRAPPING_PARAMETERS',
        });
      }

      const rawProductId =
        body.productId !== undefined && body.productId !== null
          ? Number(body.productId)
          : body.finishedProductId !== undefined &&
            body.finishedProductId !== null
          ? Number(body.finishedProductId)
          : null;

      const rawProductReference =
        typeof body.productReference === 'string'
          ? body.productReference
          : typeof body.finishedProductReference === 'string'
          ? body.finishedProductReference
          : null;

      const rawPlasticPartId =
        body.plasticPartId !== undefined && body.plasticPartId !== null
          ? Number(body.plasticPartId)
          : null;

      const rawPlasticPartCode =
        typeof body.plasticPartCode === 'string'
          ? body.plasticPartCode
          : typeof body.plasticPartReference === 'string'
          ? body.plasticPartReference
          : null;

      const operation = await recordWrappingOperation({
        productId: rawProductId,
        productReference: rawProductReference,
        plasticPartId: rawPlasticPartId,
        plasticPartCode: rawPlasticPartCode,
        quantity: Number(body.quantity),
        idempotencyKey: String(body.idempotencyKey ?? ''),
        user: actor,
        simulateFailure:
          isAllowedSimulateFailure() && Boolean(body.simulateFailure),
      });

      return res.status(operation.idempotentReplay ? 200 : 201).json({
        success: true,
        idempotentReplay: Boolean(operation.idempotentReplay),
        wrappingOperationId: operation.id,
        finishedProductReference: {
          id: operation.productId,
          reference: operation.productReference,
          denomination: operation.productDenomination,
          color: operation.productColor,
          driveConfig: operation.driveConfig,
          side: operation.side,
        },
        plasticPartReference: {
          id: operation.plasticPartId,
          code: operation.plasticPartCode,
          name: operation.plasticPartName,
          driveConfig: operation.driveConfig,
          side: operation.side,
        },
        quantityWrapped: operation.quantity,
        pvcQuantityConsumed: operation.quantity,
        plasticPartQuantityConsumed: operation.quantity,
        finishedProductQuantityCreated: operation.quantity,
        resultingBalances: operation.updatedBalances,
        operation,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to record wrapping operation',
        error,
        'Failed to record wrapping operation.'
      );
    }
  });

  // 13. Three Independent Stock Balance APIs (OPERATOR & MANAGER)
  const parseOptionalMaterialLocation = (
    raw: unknown
  ): 'WAREHOUSE' | 'PRODUCTION_LINE' | undefined => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return undefined;
    }
    const normalized = String(raw).trim().toUpperCase();
    if (normalized === 'WAREHOUSE' || normalized === 'PRODUCTION_LINE') {
      return normalized;
    }
    throw new DomainOperationError(
      'Invalid stock location filter. Allowed values: WAREHOUSE, PRODUCTION_LINE.',
      400,
      'INVALID_STOCK_LOCATION'
    );
  };

  app.get('/api/stock/pvc', requireOperator, async (req: AuthRequest, res) => {
    try {
      resolveVerifiedActor(req);
      const location = parseOptionalMaterialLocation(req.query.location);
      const pvcList = await getPVCStock(
        undefined,
        location ? { location } : undefined
      );
      const items = pvcList.map((item) => ({
        ...item,
        code: item.reference,
        name: item.denomination,
        availableQuantity: item.stockBalance,
        warehouseStockBalance: item.warehouseStockBalance,
        productionLineStockBalance: item.productionLineStockBalance,
      }));
      return res.json({
        stockCategory: 'PVC',
        ...(location ? { stockLocation: location } : {}),
        items,
        pvcStock: items,
      });
    } catch (error: any) {
      if (error instanceof DomainOperationError) {
        return res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
      }
      return sendSafeServerError(
        res,
        'Failed to load PVC stock balances',
        error,
        'Failed to load PVC stock balances.'
      );
    }
  });

  app.get(
    '/api/stock/plastic-parts',
    requireOperator,
    async (req: AuthRequest, res) => {
      try {
        resolveVerifiedActor(req);
        const location = parseOptionalMaterialLocation(req.query.location);
        const ppList = await getPlasticPartStock(
          undefined,
          location ? { location } : undefined
        );
        const items = ppList.map((item) => ({
          ...item,
          reference: item.code,
          availableQuantity: item.stockBalance,
          warehouseStockBalance: item.warehouseStockBalance,
          productionLineStockBalance: item.productionLineStockBalance,
        }));
        return res.json({
          stockCategory: 'PLASTIC_PART',
          ...(location ? { stockLocation: location } : {}),
          items,
          plasticParts: items,
        });
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to load Plastic Part stock balances',
          error,
          'Failed to load Plastic Part stock balances.'
        );
      }
    }
  );

  app.get(
    '/api/stock/finished-products',
    requireOperator,
    async (req: AuthRequest, res) => {
      try {
        resolveVerifiedActor(req);
        const fpList = await getFinishedProductStock();
        const items = fpList.map((item) => ({
          ...item,
          stockCategory: 'FINISHED_PRODUCT' as const,
          code: item.reference,
          name: item.denomination,
          availableQuantity: item.stockBalance,
        }));
        return res.json({
          stockCategory: 'FINISHED_PRODUCT',
          items,
          products: items,
        });
      } catch (error: any) {
        return sendSafeServerError(
          res,
          'Failed to load Finished Product stock balances',
          error,
          'Failed to load Finished Product stock balances.'
        );
      }
    }
  );

  // 14. Stock Movement History API with Filters (MANAGER ONLY)
  app.get(
    '/api/stock/movements',
    requireManager,
    async (req: AuthRequest, res) => {
      try {
        resolveVerifiedActor(req);
        const stockCategory = req.query.stockCategory
          ? (String(req.query.stockCategory).trim() as StockCategory)
          : undefined;
        let stockLocation: StockLocation | undefined;
        if (
          req.query.stockLocation !== undefined &&
          String(req.query.stockLocation).trim() !== ''
        ) {
          const loc = String(req.query.stockLocation).trim().toUpperCase();
          if (
            loc !== 'WAREHOUSE' &&
            loc !== 'PRODUCTION_LINE' &&
            loc !== 'FINISHED_GOODS'
          ) {
            throw new DomainOperationError(
              'Invalid stock location filter. Allowed values: WAREHOUSE, PRODUCTION_LINE, FINISHED_GOODS.',
              400,
              'INVALID_STOCK_LOCATION'
            );
          }
          stockLocation = loc;
        }
        const reference = req.query.reference
          ? String(req.query.reference).trim()
          : undefined;
        const productId =
          req.query.productId !== undefined
            ? Number(req.query.productId)
            : undefined;
        const plasticPartId =
          req.query.plasticPartId !== undefined
            ? Number(req.query.plasticPartId)
            : undefined;
        const movementType = req.query.movementType
          ? (String(req.query.movementType).trim() as StockMovementType)
          : undefined;
        const transactionType = req.query.transactionType
          ? (String(req.query.transactionType).trim() as StockTransactionType)
          : undefined;
        const fromDate = req.query.fromDate
          ? String(req.query.fromDate).trim()
          : req.query.startDate
          ? String(req.query.startDate).trim()
          : undefined;
        const toDate = req.query.toDate
          ? String(req.query.toDate).trim()
          : req.query.endDate
          ? String(req.query.endDate).trim()
          : undefined;
        const limit = req.query.limit ? Number(req.query.limit) : 200;

        const movements = await getStockMovementHistory({
          stockCategory,
          stockLocation,
          reference,
          productId,
          plasticPartId,
          movementType,
          transactionType,
          fromDate,
          toDate,
          limit,
        });

        return res.json({
          movements,
          count: movements.length,
        });
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to load stock movement history',
          error,
          'Failed to load stock movement history.'
        );
      }
    }
  );

  // 15. Unified Workspace Bootstrap Snapshot (1 HTTP + 1 SQL round-trip, strict RBAC)
  app.get(
    '/api/workspace/snapshot',
    requireOperator,
    async (req: AuthRequest, res) => {
      try {
        const actor = resolveVerifiedActor(req);
        const isManager = actor.role === 'MANAGER';
        const transfersLimit = req.query.transfersLimit
          ? Number(req.query.transfersLimit)
          : 200;
        const entriesLimit = req.query.entriesLimit
          ? Number(req.query.entriesLimit)
          : 500;
        const receiptsLimit = req.query.receiptsLimit
          ? Number(req.query.receiptsLimit)
          : 200;
        const movementsLimit = req.query.movementsLimit
          ? Number(req.query.movementsLimit)
          : 80;

        const snapshot = await getWorkspaceSnapshot({
          isManager,
          transfersLimit,
          entriesLimit,
          receiptsLimit,
          movementsLimit,
        });

        return res.json(snapshot);
      } catch (error: any) {
        if (error instanceof DomainOperationError) {
          return res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
        }
        return sendSafeServerError(
          res,
          'Failed to load workspace snapshot',
          error,
          'Failed to load workspace snapshot.'
        );
      }
    }
  );

  return app;
}

async function startServer() {
  const app = createApiApp();
  warmDatabasePool();
  const PORT = 3000;

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(
      '/assets',
      express.static(path.join(distPath, 'assets'), {
        maxAge: '1y',
        immutable: true,
      })
    );
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `POMOS Production & Stock Server running on http://0.0.0.0:${PORT}`
    );
  });
}

const invokedEntryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectServerRun =
  Boolean(__filename) && invokedEntryPath === path.resolve(__filename);

if (
  isDirectServerRun &&
  process.env.POMOS_SKIP_AUTO_LISTEN !== '1' &&
  process.env.VERCEL !== '1'
) {
  startServer();
}
