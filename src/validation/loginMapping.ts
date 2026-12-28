/**
 * Controlled username-to-Firebase-email mapping for POMOS accounts.
 *
 * Allowed everyday login usernames:
 * - "amina@epp.es" (case-insensitive) -> "amina@epp.es"
 * - "OP" (case-insensitive, e.g. "OP", "op") -> "op@epp.es"
 *
 * All other inputs are rejected (returns null).
 * Note: Role authorization is NEVER determined by this mapping; roles are
 * resolved exclusively from the PostgreSQL `users` table after Firebase ID
 * token verification.
 */
export function resolveLoginUsernameToEmail(rawUsername: string): string | null {
  const normalized = (rawUsername || '').trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (normalized === 'amina@epp.es') {
    return 'amina@epp.es';
  }

  if (normalized === 'op') {
    return 'op@epp.es';
  }

  return null;
}
