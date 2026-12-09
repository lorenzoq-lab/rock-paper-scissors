/**
 * Database connection. Two drivers, one API:
 *  - `postgres://…`  → node-postgres pool (production, CI, Docker dev)
 *  - `pglite:memory` / `pglite:<dir>` → PGlite, in-process Postgres (dev without Docker, tests)
 *
 * Services are typed against the driver-agnostic `Db`, so they never know which one runs.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { ExtractTablesWithRelations, SQL } from 'drizzle-orm';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import { migrate as migrateNodePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import * as schema from './schema';

type Schema = typeof schema;
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
/** Anything that can run queries: the root client or an open transaction. */
export type Executor = Db | Tx;

export interface DbHandle {
  db: Db;
  driver: 'node-postgres' | 'pglite';
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/** apps/server/drizzle, whether running from source (src/db) or the bundle (dist/). */
const MIGRATIONS_FOLDER =
  process.env.MIGRATIONS_DIR ??
  [
    fileURLToPath(new URL('../drizzle', import.meta.url)), // bundled: dist/index.js
    fileURLToPath(new URL('../../drizzle', import.meta.url)), // source: src/db/client.ts
  ].find((dir) => existsSync(`${dir}/meta/_journal.json`)) ??
  fileURLToPath(new URL('../../drizzle', import.meta.url));

export function isPgliteUrl(url: string): boolean {
  return url.startsWith('pglite:');
}

export interface DbOptions {
  /**
   * PEM certificate of the database's CA (e.g. Supabase's). When set, the connection is TLS
   * with full verification against this CA (certificate chain + hostname).
   */
  caCert?: string | null;
  poolMax?: number;
}

/**
 * node-postgres pool settings. With a CA cert, any `sslmode` in the URL is removed: node-postgres
 * lets URL parameters override the `ssl` object, which would silently replace verification
 * against our CA with the system trust store (and fail, or tempt someone into `no-verify`).
 */
export function pgPoolConfig(databaseUrl: string, options: DbOptions = {}): pg.PoolConfig {
  const max = options.poolMax ?? 10;
  const ca = options.caCert?.replace(/\\n/g, '\n').trim();
  if (!ca) return { connectionString: databaseUrl, max };

  const url = new URL(databaseUrl);
  for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl', 'uselibpqcompat']) {
    url.searchParams.delete(p);
  }
  return { connectionString: url.toString(), max, ssl: { ca, rejectUnauthorized: true } };
}

export function createDb(databaseUrl: string, options: DbOptions = {}): DbHandle {
  if (isPgliteUrl(databaseUrl)) {
    const target = databaseUrl.slice('pglite:'.length);
    let client: PGlite;
    if (target === 'memory' || target === '') {
      client = new PGlite();
    } else {
      mkdirSync(target, { recursive: true });
      client = new PGlite(target);
    }
    const db = drizzlePglite(client, { schema }) as unknown as Db;
    return {
      db,
      driver: 'pglite',
      migrate: () => migratePglite(db as never, { migrationsFolder: MIGRATIONS_FOLDER }),
      close: () => client.close(),
    };
  }

  const pool = new pg.Pool(pgPoolConfig(databaseUrl, options));
  const db = drizzleNodePg(pool, { schema }) as unknown as Db;
  return {
    db,
    driver: 'node-postgres',
    migrate: () => migrateNodePg(db as never, { migrationsFolder: MIGRATIONS_FOLDER }),
    close: () => pool.end(),
  };
}

/** Runs raw SQL and returns typed rows. Both drivers return `{ rows }`. */
export async function queryRows<T>(exec: Executor, query: SQL): Promise<T[]> {
  const result = (await exec.execute(query)) as unknown as { rows: T[] };
  return result.rows;
}

/** Postgres error code from a driver error, unwrapping Drizzle's query-error wrapper. */
export function pgErrorCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let depth = 0; depth < 3 && e && typeof e === 'object'; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';
