import * as dotenv from 'dotenv';
import { createPool, db } from '../src/db/index.ts';
import { users } from '../src/db/schema.ts';
import { ensureCatalogueInitialized } from '../src/db/repository.ts';
import { hashPasswordScrypt } from '../src/lib/sessionToken.ts';

dotenv.config();

const MIN_PIN_LENGTH = 4;

async function main() {
  const hasConnectionUrl = Boolean(
    (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim()
  );
  const allowDevDb = process.argv.includes('--allow-dev-db');

  if (
    !hasConnectionUrl &&
    process.env.SQL_DB_NAME === 'cloud_sql_development_database' &&
    !allowDevDb
  ) {
    console.error(
      '[POMOS][db:seed] Refusing to seed cloud_sql_development_database without DATABASE_URL/POSTGRES_URL or --allow-dev-db.'
    );
    process.exit(1);
  }

  const managerEmail = (process.env.POMOS_MANAGER_EMAIL || 'amina@epp.es')
    .trim()
    .toLowerCase();
  const operatorEmail = (process.env.POMOS_OPERATOR_EMAIL || 'op@epp.es')
    .trim()
    .toLowerCase();
  const managerSecret = (
    process.env.POMOS_MANAGER_PIN ||
    process.env.POMOS_MANAGER_PASSWORD ||
    ''
  ).trim();
  const operatorSecret = (
    process.env.POMOS_OPERATOR_PIN ||
    process.env.POMOS_OPERATOR_PASSWORD ||
    ''
  ).trim();

  if (
    managerSecret.length < MIN_PIN_LENGTH ||
    operatorSecret.length < MIN_PIN_LENGTH
  ) {
    console.error(
      `[POMOS][db:seed] POMOS_MANAGER_PIN and POMOS_OPERATOR_PIN must both be set in your environment and be at least ${MIN_PIN_LENGTH} characters long.`
    );
    process.exit(1);
  }

  if (managerSecret === operatorSecret) {
    console.error(
      '[POMOS][db:seed] POMOS_MANAGER_PIN and POMOS_OPERATOR_PIN must be different.'
    );
    process.exit(1);
  }

  const accounts = [
    {
      uid: 'pomos-uid-manager-amina',
      email: managerEmail,
      role: 'MANAGER' as const,
      passwordHash: hashPasswordScrypt(managerSecret),
    },
    {
      uid: 'pomos-uid-operator-op',
      email: operatorEmail,
      role: 'OPERATOR' as const,
      passwordHash: hashPasswordScrypt(operatorSecret),
    },
  ];

  await db.transaction(async (tx) => {
    for (const account of accounts) {
      await tx
        .insert(users)
        .values(account)
        .onConflictDoUpdate({
          target: users.uid,
          set: {
            email: account.email,
            role: account.role,
            passwordHash: account.passwordHash,
          },
        });
    }
  });

  await ensureCatalogueInitialized();

  console.log(
    `[POMOS][db:seed] Successfully provisioned accounts (${managerEmail} [MANAGER], ${operatorEmail} [OPERATOR]) and initialized the reference catalogue.`
  );
}

main()
  .catch((err) => {
    console.error('[POMOS][db:seed] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await createPool().end();
    } catch {
      // Ignore pool shutdown error
    }
  });
