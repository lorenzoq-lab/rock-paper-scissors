import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionService } from '../auth/sessions';
import type { Db, DbHandle } from '../db/client';
import { sessions as sessionsTable, wallets } from '../db/schema';
import { WalletService } from '../services/wallet';
import { createTestDb } from '../test/db';
import { createUser } from '../test/factories';
import { RecordingAlerts } from './alerts';
import { Maintenance } from './maintenance';

let handle: DbHandle;
let db: Db;
let wallet: WalletService;

beforeAll(async () => {
  handle = await createTestDb();
  db = handle.db;
  wallet = new WalletService(db);
});
afterAll(() => handle.close());

describe('ledger audit', () => {
  it('stays quiet when the books balance', async () => {
    await createUser(db, wallet);
    const alerts = new RecordingAlerts();
    const m = new Maintenance(db, new SessionService(db, 1_000), alerts);
    expect(await m.auditLedger()).toEqual([]);
    expect(alerts.raised).toEqual([]);
  });

  it('alerts when a balance is changed outside the ledger', async () => {
    const victim = await createUser(db, wallet);
    // Someone edits the cached balance directly (bug, bad migration, manual SQL...).
    await db
      .update(wallets)
      .set({ balanceCents: sql`${wallets.balanceCents} + 100000` })
      .where(sql`${wallets.userId} = ${victim.id}`);

    const alerts = new RecordingAlerts();
    const m = new Maintenance(db, new SessionService(db, 1_000), alerts);
    const violations = await m.auditLedger();

    expect(violations).toEqual([expect.objectContaining({ rule: 'wallet_mismatch' })]);
    expect(alerts.raised[0]).toMatchObject({
      event: 'ledger_invariant_violation',
      details: { count: 1 },
    });

    // Repair so other tests start from balanced books.
    await db
      .update(wallets)
      .set({ balanceCents: sql`${wallets.balanceCents} - 100000` })
      .where(sql`${wallets.userId} = ${victim.id}`);
  });

  it('alerts instead of crashing if the audit itself fails', async () => {
    const alerts = new RecordingAlerts();
    const broken = {
      execute: () => Promise.reject(new Error('db unreachable')),
    } as unknown as Db;
    const m = new Maintenance(broken, new SessionService(db, 1_000), alerts);
    await expect(m.auditLedger()).resolves.toEqual([]);
    expect(alerts.raised[0]).toMatchObject({
      event: 'maintenance_failed',
      details: { job: 'ledger_audit' },
    });
  });
});

describe('session purge', () => {
  it('deletes only expired sessions', async () => {
    const user = await createUser(db, wallet);
    let now = Date.now();
    const sessions = new SessionService(db, 60_000, () => now);
    const old = await sessions.create(user.id);
    now += 30_000;
    const fresh = await sessions.create(user.id);
    now += 45_000; // `old` expired, `fresh` still valid

    await new Maintenance(db, sessions, new RecordingAlerts()).purgeSessions();

    expect(await sessions.resolve(old.token)).toBeNull();
    expect(await sessions.resolve(fresh.token)).not.toBeNull();
    const rows = await db
      .select()
      .from(sessionsTable)
      .where(sql`${sessionsTable.userId} = ${user.id}`);
    expect(rows).toHaveLength(1);
  });
});
