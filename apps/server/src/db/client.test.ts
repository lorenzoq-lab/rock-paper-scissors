import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { createTestDb } from '../test/db';
import { pgPoolConfig, queryRows } from './client';

const CA = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----';
const SUPABASE_URL =
  'postgres://postgres.abcd:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require';

describe('pgPoolConfig', () => {
  it('without a CA cert, passes the URL through untouched', () => {
    expect(pgPoolConfig(SUPABASE_URL)).toEqual({ connectionString: SUPABASE_URL, max: 10 });
  });

  it('with a CA cert, verifies TLS against it and strips URL ssl params that would override it', () => {
    const cfg = pgPoolConfig(SUPABASE_URL, { caCert: CA, poolMax: 5 });
    expect(cfg.ssl).toEqual({ ca: CA, rejectUnauthorized: true });
    expect(cfg.max).toBe(5);
    expect(cfg.connectionString).not.toMatch(/sslmode/);
    expect(cfg.connectionString).toContain('pooler.supabase.com:5432/postgres');
    expect(cfg.connectionString).toContain('postgres.abcd:pw@');
  });

  it('accepts a CA pasted with literal \\n escapes (common in secret managers)', () => {
    const escaped = CA.replace(/\n/g, '\\n');
    expect(pgPoolConfig(SUPABASE_URL, { caCert: escaped }).ssl).toEqual({
      ca: CA,
      rejectUnauthorized: true,
    });
  });

  it('config reads DATABASE_CA_CERT and DATABASE_POOL_MAX', () => {
    const c = loadConfig({ NODE_ENV: 'test', DATABASE_CA_CERT: CA, DATABASE_POOL_MAX: '4' });
    expect(c.database).toEqual({ caCert: CA, poolMax: 4 });
  });
});

describe('row-level security', () => {
  it('is enabled on every app table (blocks Supabase’s auto-generated public API)', async () => {
    const handle = await createTestDb();
    try {
      const rows = await queryRows<{ relname: string; relrowsecurity: boolean }>(
        handle.db,
        sql`SELECT c.relname, c.relrowsecurity
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r'`,
      );
      const tables = rows.map((r) => r.relname).sort();
      expect(tables).toEqual([
        'ledger_entries',
        'ledger_txns',
        'lobbies',
        'match_players',
        'match_rounds',
        'matches',
        'sessions',
        'users',
        'wallets',
      ]);
      expect(rows.filter((r) => !r.relrowsecurity)).toEqual([]);
    } finally {
      await handle.close();
    }
  });
});
