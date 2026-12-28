import crypto from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { db, isTransientConnectionError } from './index.ts';
import { users } from './schema.ts';
import { AccountRole } from '../types/index.ts';
import {
  hashPasswordScrypt,
  MAX_PASSWORD_LENGTH,
  verifyDummyPasswordScryptAsync,
  verifyPasswordScryptAsync,
} from '../lib/sessionToken.ts';

export class PinConfigError extends Error {
  public readonly code = 'SERVER_CONFIG_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'PinConfigError';
  }
}

export interface DbUserRecord {
  id: number;
  uid: string;
  email: string;
  role: AccountRole;
  createdAt: Date;
}

const MIN_PIN_LENGTH = 4;

function normalizeRole(rawRole: string | null | undefined): AccountRole {
  return rawRole === 'MANAGER' ? 'MANAGER' : 'OPERATOR';
}

function timingSafePinEqual(provided: string, expected: string): boolean {
  const hashA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const USER_CACHE_TTL_MS = 30_000;
const MAX_CACHED_USERS = 500;
const resolvedUserCache = new Map<
  string,
  { record: DbUserRecord; expiresAt: number }
>();

function setCachedResolvedUser(cacheKey: string, record: DbUserRecord): void {
  const now = Date.now();
  if (!resolvedUserCache.has(cacheKey) && resolvedUserCache.size >= MAX_CACHED_USERS) {
    for (const [k, entry] of resolvedUserCache.entries()) {
      if (entry.expiresAt <= now) {
        resolvedUserCache.delete(k);
      }
    }
    if (resolvedUserCache.size >= MAX_CACHED_USERS) {
      const oldestKey = resolvedUserCache.keys().next().value;
      if (oldestKey !== undefined) {
        resolvedUserCache.delete(oldestKey);
      }
    }
  }
  resolvedUserCache.delete(cacheKey);
  resolvedUserCache.set(cacheKey, {
    record,
    expiresAt: now + USER_CACHE_TTL_MS,
  });
}

export function invalidateResolvedUserCache(uid: string, email: string): void {
  const cacheKey = `${(uid || '').trim()}:${(email || '').trim().toLowerCase()}`;
  resolvedUserCache.delete(cacheKey);
}

async function resolveOrProvisionCanonicalPinUser(
  role: AccountRole,
  matchedPin: string
): Promise<DbUserRecord> {
  const canonical =
    role === 'MANAGER'
      ? {
          uid: 'pomos-uid-manager-amina',
          email: (process.env.POMOS_MANAGER_EMAIL || 'amina@epp.es')
            .trim()
            .toLowerCase(),
          role: 'MANAGER' as const,
        }
      : {
          uid: 'pomos-uid-operator-op',
          email: (process.env.POMOS_OPERATOR_EMAIL || 'op@epp.es')
            .trim()
            .toLowerCase(),
          role: 'OPERATOR' as const,
        };

  const fetchByUid = () =>
    db.select().from(users).where(eq(users.uid, canonical.uid)).limit(1);

  let rows;
  try {
    rows = await fetchByUid();
  } catch (firstErr) {
    if (isTransientConnectionError(firstErr)) {
      rows = await fetchByUid();
    } else {
      throw firstErr;
    }
  }

  if (rows.length === 0) {
    const passwordHash = hashPasswordScrypt(matchedPin);
    await db
      .insert(users)
      .values({
        uid: canonical.uid,
        email: canonical.email,
        role: canonical.role,
        passwordHash,
      })
      .onConflictDoNothing();

    rows = await fetchByUid();
  }

  if (rows.length === 0) {
    throw new Error('Failed to initialize provisioned account in database.');
  }

  const row = rows[0];
  const record: DbUserRecord = {
    id: row.id,
    uid: row.uid,
    email: row.email,
    role: normalizeRole(row.role),
    createdAt: row.createdAt,
  };

  const cacheKey = `${record.uid.trim()}:${record.email.trim().toLowerCase()}`;
  setCachedResolvedUser(cacheKey, record);
  return record;
}

/**
 * Verifies a PIN-only sign-in request for either the Manager or Operator role.
 *
 * - If `POMOS_MANAGER_PIN` and/or `POMOS_OPERATOR_PIN` are configured in server environment
 *   variables (recommended for Vercel), verifies the submitted PIN in constant time using
 *   SHA-256 digests and resolves (or provisions on first login) the canonical PostgreSQL user.
 * - Otherwise, verifies the submitted PIN against all provisioned accounts' salted `scrypt`
 *   hashes in PostgreSQL without short-circuiting to prevent timing enumeration.
 */
export async function verifyProvisionedUserByPin(
  rawPin: string
): Promise<DbUserRecord | null> {
  const cleanPin = typeof rawPin === 'string' ? rawPin.trim() : '';
  if (!cleanPin || cleanPin.length > MAX_PASSWORD_LENGTH) {
    await verifyDummyPasswordScryptAsync(cleanPin);
    return null;
  }

  const envManagerPin = (process.env.POMOS_MANAGER_PIN || '').trim();
  const envOperatorPin = (process.env.POMOS_OPERATOR_PIN || '').trim();

  if (envManagerPin || envOperatorPin) {
    if (
      (envManagerPin && envManagerPin.length < MIN_PIN_LENGTH) ||
      (envOperatorPin && envOperatorPin.length < MIN_PIN_LENGTH)
    ) {
      throw new PinConfigError(
        `Configured Manager and Operator PINs must each be at least ${MIN_PIN_LENGTH} characters long.`
      );
    }

    if (
      envManagerPin &&
      envOperatorPin &&
      timingSafePinEqual(envManagerPin, envOperatorPin)
    ) {
      throw new PinConfigError(
        'POMOS_MANAGER_PIN and POMOS_OPERATOR_PIN must be different.'
      );
    }

    const matchesManager = envManagerPin
      ? timingSafePinEqual(cleanPin, envManagerPin)
      : false;
    const matchesOperator = envOperatorPin
      ? timingSafePinEqual(cleanPin, envOperatorPin)
      : false;

    if (!matchesManager && !matchesOperator) {
      return null;
    }

    const matchedRole: AccountRole = matchesManager ? 'MANAGER' : 'OPERATOR';
    return await resolveOrProvisionCanonicalPinUser(matchedRole, cleanPin);
  }

  try {
    const fetchAllUsers = () => db.select().from(users).limit(10);

    let rows;
    try {
      rows = await fetchAllUsers();
    } catch (firstErr) {
      if (isTransientConnectionError(firstErr)) {
        rows = await fetchAllUsers();
      } else {
        throw firstErr;
      }
    }

    if (rows.length === 0) {
      await verifyDummyPasswordScryptAsync(cleanPin);
      return null;
    }

    const results = await Promise.all(
      rows.map(async (row) => ({
        row,
        valid: await verifyPasswordScryptAsync(cleanPin, row.passwordHash),
      }))
    );

    const matched = results.filter((r) => r.valid);
    if (matched.length !== 1) {
      return null;
    }

    const userRow = matched[0].row;
    const record: DbUserRecord = {
      id: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      role: normalizeRole(userRow.role),
      createdAt: userRow.createdAt,
    };

    const cacheKey = `${record.uid.trim()}:${record.email.trim().toLowerCase()}`;
    setCachedResolvedUser(cacheKey, record);
    return record;
  } catch (error) {
    if (error instanceof PinConfigError) {
      throw error;
    }
    console.error('Database query failed in verifyProvisionedUserByPin:', error);
    throw new Error('Failed to verify PIN credentials.', { cause: error });
  }
}

/**
 * Verifies a pre-provisioned user's password against their salted `scrypt`
 * hash stored in PostgreSQL `users.password_hash` without blocking the event loop.
 */
export async function verifyProvisionedUserCredentials(
  email: string,
  password: string
): Promise<DbUserRecord | null> {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || !password || password.length > MAX_PASSWORD_LENGTH) {
    await verifyDummyPasswordScryptAsync(password);
    return null;
  }

  try {
    const fetchUserRows = () =>
      db
        .select()
        .from(users)
        .where(sql`LOWER(${users.email}) = ${cleanEmail}`)
        .limit(1);

    let rows;
    try {
      rows = await fetchUserRows();
    } catch (firstErr) {
      if (isTransientConnectionError(firstErr)) {
        rows = await fetchUserRows();
      } else {
        throw firstErr;
      }
    }

    if (rows.length === 0) {
      await verifyDummyPasswordScryptAsync(password);
      return null;
    }

    const userRow = rows[0];
    const isValid = await verifyPasswordScryptAsync(password, userRow.passwordHash);
    if (!isValid) {
      return null;
    }

    const record: DbUserRecord = {
      id: userRow.id,
      uid: userRow.uid,
      email: userRow.email,
      role: normalizeRole(userRow.role),
      createdAt: userRow.createdAt,
    };

    // Pre-warm auth lookup cache so immediate post-login API requests skip DB user lookup
    const cacheKey = `${record.uid.trim()}:${record.email.trim().toLowerCase()}`;
    setCachedResolvedUser(cacheKey, record);

    return record;
  } catch (error) {
    console.error(
      'Database query failed in verifyProvisionedUserCredentials:',
      error
    );
    throw new Error('Failed to verify account credentials.', { cause: error });
  }
}

/**
 * Resolves a verified user (UID + Email) against pre-provisioned
 * records in the PostgreSQL `users` table.
 *
 * Security invariants:
 * - Established accounts require BOTH exact UID and exact email matching.
 * - One-time UID binding is permitted ONLY for explicitly designated
 *   `pending-firebase-uid-*` migration placeholders.
 * - Established `pomos-uid-*` or bound accounts are NEVER rebound to another UID.
 * - NEVER auto-creates or self-registers accounts in `users`.
 */
export async function resolveProvisionedUser(
  uid: string,
  email: string
): Promise<DbUserRecord | null> {
  const cleanUid = (uid || '').trim();
  const cleanEmail = (email || '').trim().toLowerCase();

  if (!cleanUid || !cleanEmail) {
    return null;
  }

  const cacheKey = `${cleanUid}:${cleanEmail}`;
  const now = Date.now();
  const cached = resolvedUserCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.record;
  }

  try {
    // 1. Fast single-query lookup by verified UID (requires exact UID + email match)
    const byUid = await db
      .select()
      .from(users)
      .where(eq(users.uid, cleanUid))
      .limit(1);

    if (byUid.length > 0) {
      const existing = byUid[0];
      if (existing.email.trim().toLowerCase() !== cleanEmail) {
        resolvedUserCache.delete(cacheKey);
        return null;
      }
      const record: DbUserRecord = {
        id: existing.id,
        uid: existing.uid,
        email: existing.email,
        role: normalizeRole(existing.role),
        createdAt: existing.createdAt,
      };
      setCachedResolvedUser(cacheKey, record);
      return record;
    }

    // 2. Check if a pending migration placeholder exists for this verified email.
    //    Established accounts (including `pomos-uid-*`) are NEVER rebound.
    return await db.transaction(async (tx) => {
      const byEmail = await tx
        .select()
        .from(users)
        .where(sql`LOWER(${users.email}) = ${cleanEmail}`)
        .limit(1);

      if (byEmail.length > 0) {
        const matched = byEmail[0];
        if (matched.uid.startsWith('pending-firebase-uid-')) {
          const updated = await tx
            .update(users)
            .set({
              uid: cleanUid,
              email: cleanEmail,
            })
            .where(eq(users.id, matched.id))
            .returning();
          return {
            id: updated[0].id,
            uid: updated[0].uid,
            email: updated[0].email,
            role: normalizeRole(updated[0].role),
            createdAt: updated[0].createdAt,
          };
        }
      }

      // 3. Not provisioned or UID mismatch -> Deny access (never auto-register)
      return null;
    });
  } catch (error) {
    console.error('Database query failed in resolveProvisionedUser:', error);
    throw new Error('Failed to verify provisioned user record.', {
      cause: error,
    });
  }
}

export async function getUserByUid(uid: string): Promise<DbUserRecord | null> {
  try {
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);
    if (rows.length === 0) return null;
    return {
      id: rows[0].id,
      uid: rows[0].uid,
      email: rows[0].email,
      role: normalizeRole(rows[0].role),
      createdAt: rows[0].createdAt,
    };
  } catch (error) {
    console.error('Database query failed in getUserByUid:', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function getUsers(): Promise<DbUserRecord[]> {
  try {
    const rows = await db.select().from(users);
    return rows.map((r) => ({
      id: r.id,
      uid: r.uid,
      email: r.email,
      role: normalizeRole(r.role),
      createdAt: r.createdAt,
    }));
  } catch (error) {
    console.error('Database query failed in getUsers:', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}
