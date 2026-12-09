/**
 * Test database.
 *  - Default: fresh in-memory PGlite per call (no Docker needed, fully isolated).
 *  - TEST_DATABASE_URL=postgres://… : real Postgres (CI). Tables are truncated on each call,
 *    and vitest.config.ts disables file parallelism so files don't share state.
 *    Real Postgres is what makes the concurrency tests meaningful (true row locks).
 */
import { sql } from 'drizzle-orm';
import { createDb, type DbHandle } from '../db/client';

export const usingRealPostgres = Boolean(process.env.TEST_DATABASE_URL);

const TABLES = [
  'ledger_entries',
  'ledger_txns',
  'match_rounds',
  'match_players',
  'matches',
  'lobbies',
  'sessions',
  'wallets',
  'users',
];

export async function createTestDb(): Promise<DbHandle> {
  const url = process.env.TEST_DATABASE_URL ?? 'pglite:memory';
  const handle = createDb(url);
  await handle.migrate();
  if (usingRealPostgres) {
    await handle.db.execute(sql.raw(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`));
  }
  return handle;
}
