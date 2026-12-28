import crypto from 'crypto';
import { DecodedIdToken } from 'firebase-admin/auth';

const TOKEN_PREFIX = 'pomos.';
const TOKEN_TTL_SECONDS = 12 * 60 * 60; // 12 hours
export const MAX_TOKEN_LENGTH = 4096;
export const MAX_PASSWORD_LENGTH = 256;
const MAX_CLOCK_SKEW_SECONDS = 60;
const MAX_REVOKED_TOKENS = 5_000;

export const POMOS_TOKEN_ISSUER = 'pomos-auth-server';
export const POMOS_TOKEN_AUDIENCE = 'pomos-industrial-app';
export const MIN_SIGNING_SECRET_BYTES = 32;

export class SigningSecretConfigError extends Error {
  public readonly code = 'SIGNING_SECRET_CONFIG_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'SigningSecretConfigError';
  }
}

// Memoized derived signing key so hot authenticated routes avoid re-hashing on every request
let cachedRawSecret: string | undefined;
let cachedDerivedKey: Buffer | undefined;

// Bounded server-side token revocation registry (key -> expiresAtSec)
const revokedTokenRegistry = new Map<string, number>();

function pruneRevokedTokens(nowSec: number): void {
  for (const [key, expSec] of revokedTokenRegistry.entries()) {
    if (expSec <= nowSec) {
      revokedTokenRegistry.delete(key);
    }
  }
  while (revokedTokenRegistry.size > MAX_REVOKED_TOKENS) {
    const oldestKey = revokedTokenRegistry.keys().next().value;
    if (oldestKey === undefined) break;
    revokedTokenRegistry.delete(oldestKey);
  }
}

function deriveTokenFallbackDigest(token: string): string {
  return `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`;
}

/**
 * Revokes a signed POMOS bearer token immediately on the server until its expiration.
 */
export function revokePomosToken(token: string): void {
  if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return;
  const nowSec = Math.floor(Date.now() / 1000);
  pruneRevokedTokens(nowSec);

  let expSec = nowSec + TOKEN_TTL_SECONDS;
  let revocationKey = deriveTokenFallbackDigest(token);

  try {
    const body = token.slice(TOKEN_PREFIX.length);
    const dotIdx = body.indexOf('.');
    if (dotIdx > 0) {
      const payload = JSON.parse(
        Buffer.from(body.slice(0, dotIdx), 'base64url').toString('utf8')
      );
      if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp)) {
        expSec = Math.max(nowSec + 60, Math.floor(payload.exp));
      }
      if (typeof payload?.jti === 'string' && payload.jti.trim()) {
        revocationKey = `jti:${payload.jti.trim()}`;
      }
    }
  } catch {
    // Fallback to SHA-256 digest key
  }

  revokedTokenRegistry.set(revocationKey, expSec);
  revokedTokenRegistry.set(deriveTokenFallbackDigest(token), expSec);
}

export function isPomosTokenRevoked(token: string, jti?: string): boolean {
  if (revokedTokenRegistry.size === 0) return false;
  const nowSec = Math.floor(Date.now() / 1000);

  if (jti) {
    const jtiExp = revokedTokenRegistry.get(`jti:${jti}`);
    if (jtiExp !== undefined) {
      if (jtiExp > nowSec) return true;
      revokedTokenRegistry.delete(`jti:${jti}`);
    }
  }

  const digestKey = deriveTokenFallbackDigest(token);
  const digestExp = revokedTokenRegistry.get(digestKey);
  if (digestExp !== undefined) {
    if (digestExp > nowSec) return true;
    revokedTokenRegistry.delete(digestKey);
  }

  return false;
}

export function clearRevokedTokensForTest(): void {
  revokedTokenRegistry.clear();
}

/**
 * Validates that `POMOS_TOKEN_SECRET` is explicitly configured and contains at least
 * 32 bytes of strong secret material.
 *
 * Security invariants:
 * - Never falls back to a static string or `SQL_PASSWORD`.
 * - Never generates a random per-startup key.
 * - Preserves deterministic SHA-256 key derivation (`pomos-auth-v1:<secret>`) for existing tokens.
 */
export function validateSigningSecretConfig(secretOverride?: string): Buffer {
  const rawSecret =
    secretOverride !== undefined
      ? secretOverride
      : process.env.POMOS_TOKEN_SECRET;

  if (!rawSecret || typeof rawSecret !== 'string') {
    throw new SigningSecretConfigError(
      'Fatal configuration error: POMOS_TOKEN_SECRET environment variable is missing. Configure at least 32 bytes of cryptographically secure secret material.'
    );
  }

  if (
    secretOverride === undefined &&
    cachedDerivedKey &&
    cachedRawSecret === rawSecret
  ) {
    return cachedDerivedKey;
  }

  const trimmed = rawSecret.trim();
  const byteLength = Buffer.byteLength(trimmed, 'utf8');
  if (byteLength < MIN_SIGNING_SECRET_BYTES) {
    throw new SigningSecretConfigError(
      `Fatal configuration error: POMOS_TOKEN_SECRET is insufficiently strong (${byteLength} bytes). At least ${MIN_SIGNING_SECRET_BYTES} bytes are required.`
    );
  }

  // Reject trivial single-character repeated placeholders (e.g., "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
  const uniqueChars = new Set(trimmed).size;
  if (uniqueChars < 8) {
    throw new SigningSecretConfigError(
      'Fatal configuration error: POMOS_TOKEN_SECRET lacks sufficient entropy (fewer than 8 distinct characters).'
    );
  }

  const derived = crypto
    .createHash('sha256')
    .update(`pomos-auth-v1:${rawSecret}`)
    .digest();

  if (secretOverride === undefined) {
    cachedRawSecret = rawSecret;
    cachedDerivedKey = derived;
  }

  return derived;
}

function getSigningSecret(): Buffer {
  return validateSigningSecretConfig();
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(derivedKey);
    });
  });
}

/**
 * Hashes a password using Node's cryptographic `scrypt` KDF with a 16-byte random salt.
 * Format: `scrypt$<saltHex>$<derivedKeyHex>`
 */
export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Constant-time verification of a password against a stored `scrypt` hash (synchronous).
 */
export function verifyPasswordScrypt(
  password: string,
  storedHash: string | null | undefined
): boolean {
  if (!password || password.length > MAX_PASSWORD_LENGTH || !storedHash) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expectedKey = Buffer.from(parts[2], 'hex');
    if (salt.length !== 16 || expectedKey.length !== 64) return false;

    const actualKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(actualKey, expectedKey);
  } catch {
    return false;
  }
}

/**
 * Non-blocking async constant-time verification of a password against a stored `scrypt` hash.
 * Runs scrypt on libuv's worker pool so concurrent API requests are never stalled during login.
 */
export async function verifyPasswordScryptAsync(
  password: string,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!password || password.length > MAX_PASSWORD_LENGTH || !storedHash) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expectedKey = Buffer.from(parts[2], 'hex');
    if (salt.length !== 16 || expectedKey.length !== 64) return false;

    const actualKey = await scryptAsync(password, salt, 64);
    return crypto.timingSafeEqual(actualKey, expectedKey);
  } catch {
    return false;
  }
}

// Precomputed valid dummy scrypt hash used to equalize response timing when a username does not exist
const DUMMY_SCRYPT_HASH = hashPasswordScrypt(
  'pomos-dummy-timing-equalization-guard'
);

/**
 * Performs a dummy `scrypt` verification to prevent timing side-channel enumeration
 * between unknown usernames and valid usernames with an incorrect password.
 */
export function verifyDummyPasswordScrypt(password: string): void {
  const candidate =
    typeof password === 'string' && password.length > 0
      ? password.slice(0, MAX_PASSWORD_LENGTH)
      : 'invalid-empty-password';
  verifyPasswordScrypt(candidate, DUMMY_SCRYPT_HASH);
}

export async function verifyDummyPasswordScryptAsync(
  password: string
): Promise<void> {
  const candidate =
    typeof password === 'string' && password.length > 0
      ? password.slice(0, MAX_PASSWORD_LENGTH)
      : 'invalid-empty-password';
  await verifyPasswordScryptAsync(candidate, DUMMY_SCRYPT_HASH);
}

/**
 * Issues a cryptographically signed HMAC-SHA256 bearer token for a verified POMOS account.
 * Note: Role is intentionally NOT trusted from the token; `requireAuth` resolves
 * the user's role from the PostgreSQL `users` table.
 */
export function issueSignedPomosToken(params: {
  uid: string;
  email: string;
  ttlSeconds?: number;
  issOverride?: string;
  audOverride?: string;
}): string {
  const signingKey = getSigningSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + (params.ttlSeconds ?? TOKEN_TTL_SECONDS);
  const jti = crypto.randomBytes(16).toString('hex');

  const payloadObj = {
    jti,
    uid: params.uid,
    sub: params.uid,
    email: params.email.toLowerCase(),
    email_verified: true,
    iat: nowSec,
    exp: expSec,
    iss: params.issOverride ?? POMOS_TOKEN_ISSUER,
    aud: params.audOverride ?? POMOS_TOKEN_AUDIENCE,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString(
    'base64url'
  );
  const sigB64 = crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64)
    .digest('base64url');

  return `${TOKEN_PREFIX}${payloadB64}.${sigB64}`;
}

/**
 * Verifies a signed POMOS bearer token, checking HMAC-SHA256 signature,
 * payload structure, issuer (`iss`), audience (`aud`), clock skew (`iat`),
 * revocation (`jti`), and expiration (`exp`).
 */
export function verifySignedPomosToken(token: string): DecodedIdToken {
  const signingKey = getSigningSecret();

  if (
    typeof token !== 'string' ||
    token.length > MAX_TOKEN_LENGTH ||
    !token.startsWith(TOKEN_PREFIX)
  ) {
    const err: any = new Error('Invalid token prefix.');
    err.code = 'auth/argument-error';
    throw err;
  }

  const body = token.slice(TOKEN_PREFIX.length);
  const dotIdx = body.indexOf('.');
  if (
    dotIdx <= 0 ||
    dotIdx === body.length - 1 ||
    body.indexOf('.', dotIdx + 1) !== -1
  ) {
    const err: any = new Error('Malformed token structure.');
    err.code = 'auth/argument-error';
    throw err;
  }

  const payloadB64 = body.slice(0, dotIdx);
  const providedSigB64 = body.slice(dotIdx + 1);

  const expectedSigBuf = crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64)
    .digest();

  let providedSigBuf: Buffer;
  try {
    providedSigBuf = Buffer.from(providedSigB64, 'base64url');
  } catch {
    const err: any = new Error('Invalid token signature encoding.');
    err.code = 'auth/argument-error';
    throw err;
  }

  if (
    providedSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)
  ) {
    const err: any = new Error('Token cryptographic signature mismatch.');
    err.code = 'auth/argument-error';
    throw err;
  }

  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    const err: any = new Error('Invalid token JSON payload.');
    err.code = 'auth/argument-error';
    throw err;
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const err: any = new Error('Invalid token payload structure.');
    err.code = 'auth/argument-error';
    throw err;
  }

  if (payload.iss !== POMOS_TOKEN_ISSUER) {
    const err: any = new Error('Token issuer validation failed.');
    err.code = 'auth/argument-error';
    throw err;
  }

  if (payload.aud !== POMOS_TOKEN_AUDIENCE) {
    const err: any = new Error('Token audience validation failed.');
    err.code = 'auth/argument-error';
    throw err;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    const err: any = new Error('Token missing valid expiration claim.');
    err.code = 'auth/argument-error';
    throw err;
  }

  if (payload.exp <= nowSec) {
    const err: any = new Error('Token has expired.');
    err.code = 'auth/id-token-expired';
    throw err;
  }

  if (
    typeof payload.iat === 'number' &&
    Number.isFinite(payload.iat) &&
    payload.iat > nowSec + MAX_CLOCK_SKEW_SECONDS
  ) {
    const err: any = new Error('Token issued-at timestamp is invalid.');
    err.code = 'auth/argument-error';
    throw err;
  }

  const jti =
    typeof payload.jti === 'string' && payload.jti.trim()
      ? payload.jti.trim()
      : undefined;
  if (isPomosTokenRevoked(token, jti)) {
    const err: any = new Error('Token has been revoked.');
    err.code = 'auth/id-token-revoked';
    throw err;
  }

  if (
    typeof payload.uid !== 'string' ||
    !payload.uid.trim() ||
    typeof payload.email !== 'string' ||
    !payload.email.trim()
  ) {
    const err: any = new Error('Token missing required identity claims.');
    err.code = 'auth/argument-error';
    throw err;
  }

  return {
    uid: payload.uid.trim(),
    sub: String(payload.sub || payload.uid).trim(),
    email: payload.email.trim().toLowerCase(),
    email_verified: true,
    iat: typeof payload.iat === 'number' ? payload.iat : nowSec,
    exp: payload.exp,
    auth_time: typeof payload.iat === 'number' ? payload.iat : nowSec,
    iss: POMOS_TOKEN_ISSUER,
    aud: POMOS_TOKEN_AUDIENCE,
    firebase: {
      identities: { email: [payload.email.trim().toLowerCase()] },
      sign_in_provider: 'password',
    },
  } as DecodedIdToken;
}
