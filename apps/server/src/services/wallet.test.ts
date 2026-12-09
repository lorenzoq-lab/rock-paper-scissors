import { SIGNUP_BONUS_CENTS } from '@rps/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db, DbHandle } from '../db/client';
import { createTestDb, usingRealPostgres } from '../test/db';
import { createMatch, createUser } from '../test/factories';
import { checkLedgerInvariants } from './ledger-invariants';
import {
  accounts,
  InsufficientFundsError,
  LedgerError,
  WalletService,
  type MoneyAuditRecord,
} from './wallet';

let handle: DbHandle;
let db: Db;
let wallet: WalletService;

beforeAll(async () => {
  handle = await createTestDb();
  db = handle.db;
  wallet = new WalletService(db);
});
afterAll(() => handle.close());

// Every test must leave the books balanced.
beforeEach(async () => {
  expect(await checkLedgerInvariants(db)).toEqual([]);
});

describe('openAccount', () => {
  it('grants the $50 signup bonus through the ledger', async () => {
    const user = await createUser(db, wallet);
    expect(await wallet.getBalance(user.id)).toBe(SIGNUP_BONUS_CENTS);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });
});

describe('holdWagers', () => {
  it('debits both players and fills escrow in one txn', async () => {
    const [a, b] = [await createUser(db, wallet), await createUser(db, wallet)];
    const match = await createMatch(db, 500);

    const res = await wallet.holdWagers(match.id, [
      { userId: a.id, cents: 500 },
      { userId: b.id, cents: 500 },
    ]);

    expect(res.applied).toBe(true);
    expect(res.balances.get(a.id)).toBe(4_500);
    expect(res.balances.get(b.id)).toBe(4_500);
    expect(await wallet.accountBalance(accounts.escrow(match.id))).toBe(1_000);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });

  it('debits nobody if one player cannot cover the stake', async () => {
    const [rich, poor] = [await createUser(db, wallet), await createUser(db, wallet)];
    const drain = await createMatch(db, 5_000);
    await wallet.holdWagers(drain.id, [{ userId: poor.id, cents: 5_000 }]);

    const match = await createMatch(db, 1_000);
    await expect(
      wallet.holdWagers(match.id, [
        { userId: rich.id, cents: 1_000 },
        { userId: poor.id, cents: 1_000 },
      ]),
    ).rejects.toBeInstanceOf(InsufficientFundsError);

    expect(await wallet.getBalance(rich.id)).toBe(5_000);
    expect(await wallet.getBalance(poor.id)).toBe(0);
    expect(await wallet.accountBalance(accounts.escrow(match.id))).toBe(0);
  });

  it('is idempotent: replaying the same hold never double-debits', async () => {
    const a = await createUser(db, wallet);
    const match = await createMatch(db, 500);
    const first = await wallet.holdWagers(match.id, [{ userId: a.id, cents: 500 }]);
    const again = await wallet.holdWagers(match.id, [{ userId: a.id, cents: 500 }]);

    expect(first.applied).toBe(true);
    expect(again).toMatchObject({ applied: false, txnId: first.txnId });
    expect(await wallet.getBalance(a.id)).toBe(4_500);
  });

  it('rejects invalid stakes', async () => {
    const a = await createUser(db, wallet);
    const match = await createMatch(db, 500);
    for (const cents of [0, -500, 1.5]) {
      await expect(wallet.holdWagers(match.id, [{ userId: a.id, cents }])).rejects.toBeInstanceOf(
        LedgerError,
      );
    }
    await expect(
      wallet.holdWagers(match.id, [
        { userId: a.id, cents: 500 },
        { userId: a.id, cents: 500 },
      ]),
    ).rejects.toBeInstanceOf(LedgerError);
    expect(await wallet.getBalance(a.id)).toBe(5_000);
  });
});

describe('payout and refund', () => {
  async function heldMatch(wager = 500) {
    const [a, b] = [await createUser(db, wallet), await createUser(db, wallet)];
    const match = await createMatch(db, wager);
    await wallet.holdWagers(match.id, [
      { userId: a.id, cents: wager },
      { userId: b.id, cents: wager },
    ]);
    return { a, b, match };
  }

  it('payout gives the winner the whole pot and empties escrow', async () => {
    const { a, b, match } = await heldMatch(1_500);
    const res = await wallet.payout(match.id, a.id);

    expect(res.applied).toBe(true);
    expect(await wallet.getBalance(a.id)).toBe(5_000 - 1_500 + 3_000);
    expect(await wallet.getBalance(b.id)).toBe(5_000 - 1_500);
    expect(await wallet.accountBalance(accounts.escrow(match.id))).toBe(0);
  });

  it('a match settles exactly once: repeat payout and later refund are no-ops', async () => {
    const { a, b, match } = await heldMatch();
    await wallet.payout(match.id, a.id);
    expect((await wallet.payout(match.id, a.id)).applied).toBe(false);
    expect((await wallet.payout(match.id, b.id)).applied).toBe(false);
    expect((await wallet.refund(match.id)).applied).toBe(false);
    expect(await wallet.getBalance(a.id)).toBe(5_500);
    expect(await wallet.getBalance(b.id)).toBe(4_500);
  });

  it('refund returns each stake; payout afterwards is a no-op', async () => {
    const { a, b, match } = await heldMatch();
    expect((await wallet.refund(match.id)).applied).toBe(true);
    expect((await wallet.payout(match.id, a.id)).applied).toBe(false);
    expect(await wallet.getBalance(a.id)).toBe(5_000);
    expect(await wallet.getBalance(b.id)).toBe(5_000);
    expect(await wallet.accountBalance(accounts.escrow(match.id))).toBe(0);
  });

  it('refund without a hold is an error', async () => {
    const match = await createMatch(db, 500);
    await expect(wallet.refund(match.id)).rejects.toBeInstanceOf(LedgerError);
  });
});

describe('postTxn guards', () => {
  it('rejects unbalanced txns', async () => {
    const a = await createUser(db, wallet);
    await expect(
      wallet.transaction((tx) =>
        wallet.postTxn(tx, {
          kind: 'payout',
          idempotencyKey: 'bad-1',
          entries: [
            { account: accounts.house, amountCents: -100 },
            { account: accounts.user(a.id), amountCents: 200 },
          ],
        }),
      ),
    ).rejects.toThrow(/unbalanced/);
    expect(await wallet.getBalance(a.id)).toBe(5_000);
  });
});

describe(`concurrency (${usingRealPostgres ? 'real Postgres' : 'PGlite — serialized'})`, () => {
  it('20 parallel $5 holds against $50 → exactly 10 succeed, balance never negative', async () => {
    const a = await createUser(db, wallet);
    const matchIds = await Promise.all(
      Array.from({ length: 20 }, async () => (await createMatch(db, 500)).id),
    );

    const results = await Promise.allSettled(
      matchIds.map((id) => wallet.holdWagers(id, [{ userId: a.id, cents: 500 }])),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(10);
    expect(failed).toHaveLength(10);
    for (const f of failed) {
      expect((f as PromiseRejectedResult).reason).toBeInstanceOf(InsufficientFundsError);
    }
    expect(await wallet.getBalance(a.id)).toBe(0);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });

  it('the same hold fired 10× in parallel debits once', async () => {
    const a = await createUser(db, wallet);
    const match = await createMatch(db, 500);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => wallet.holdWagers(match.id, [{ userId: a.id, cents: 500 }])),
    );
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    expect(await wallet.getBalance(a.id)).toBe(4_500);
  });

  it('opposite-order two-player holds do not deadlock', async () => {
    const [a, b] = [await createUser(db, wallet), await createUser(db, wallet)];
    const jobs = Array.from({ length: 10 }, async (_, i) => {
      const m = await createMatch(db, 100);
      const stakes =
        i % 2 === 0
          ? [
              { userId: a.id, cents: 100 },
              { userId: b.id, cents: 100 },
            ]
          : [
              { userId: b.id, cents: 100 },
              { userId: a.id, cents: 100 },
            ];
      return wallet.holdWagers(m.id, stakes);
    });
    await Promise.all(jobs);
    expect(await wallet.getBalance(a.id)).toBe(4_000);
    expect(await wallet.getBalance(b.id)).toBe(4_000);
  });

  it('concurrent payout + refund settle the match exactly once', async () => {
    const [a, b] = [await createUser(db, wallet), await createUser(db, wallet)];
    const match = await createMatch(db, 500);
    await wallet.holdWagers(match.id, [
      { userId: a.id, cents: 500 },
      { userId: b.id, cents: 500 },
    ]);
    const results = await Promise.all([
      wallet.payout(match.id, a.id),
      wallet.refund(match.id),
      wallet.payout(match.id, b.id),
    ]);
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    const total = (await wallet.getBalance(a.id))! + (await wallet.getBalance(b.id))!;
    expect(total).toBe(10_000);
    expect(await wallet.accountBalance(accounts.escrow(match.id))).toBe(0);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });
});

describe('audit log', () => {
  it('emits one record per committed money txn, after commit', async () => {
    const records: MoneyAuditRecord[] = [];
    const audited = new WalletService(db, { audit: (r) => records.push(r) });
    const [a, b] = [await createUser(db, audited), await createUser(db, audited)];
    expect(records.map((r) => r.kind)).toEqual(['signup_bonus', 'signup_bonus']);

    const match = await createMatch(db, 500);
    await audited.holdWagers(match.id, [
      { userId: a.id, cents: 500 },
      { userId: b.id, cents: 500 },
    ]);
    await audited.payout(match.id, a.id);

    expect(records.map((r) => r.kind)).toEqual([
      'signup_bonus',
      'signup_bonus',
      'wager_hold',
      'payout',
    ]);
    expect(records.at(-1)).toMatchObject({
      kind: 'payout',
      idempotencyKey: `settle:${match.id}`,
      matchId: match.id,
      balances: { [a.id]: 5_500 },
    });
    for (const r of records) {
      expect(r.entries.reduce((s, e) => s + e.amountCents, 0)).toBe(0);
    }
  });

  it('never records a txn that rolled back', async () => {
    const records: MoneyAuditRecord[] = [];
    const audited = new WalletService(db, { audit: (r) => records.push(r) });
    const a = await createUser(db, audited);
    records.length = 0;
    const match = await createMatch(db, 999_999);
    await expect(
      audited.holdWagers(match.id, [{ userId: a.id, cents: 999_999 }]),
    ).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(records).toEqual([]);
  });

  it('does not re-record an idempotent replay', async () => {
    const records: MoneyAuditRecord[] = [];
    const audited = new WalletService(db, { audit: (r) => records.push(r) });
    const a = await createUser(db, audited);
    const match = await createMatch(db, 500);
    await audited.holdWagers(match.id, [{ userId: a.id, cents: 500 }]);
    await audited.holdWagers(match.id, [{ userId: a.id, cents: 500 }]);
    expect(records.filter((r) => r.kind === 'wager_hold')).toHaveLength(1);
  });

  it('refuses to move money outside wallet.transaction()', async () => {
    const a = await createUser(db, wallet);
    await expect(
      db.transaction((tx) =>
        wallet.postTxn(tx, {
          kind: 'payout',
          idempotencyKey: `sneaky-${a.id}`,
          entries: [
            { account: accounts.house, amountCents: -100 },
            { account: accounts.user(a.id), amountCents: 100 },
          ],
        }),
      ),
    ).rejects.toThrow(/wallet\.transaction/);
    expect(await wallet.getBalance(a.id)).toBe(5_000);
  });
});
