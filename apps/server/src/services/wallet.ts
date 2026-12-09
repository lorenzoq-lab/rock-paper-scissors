/**
 * WalletService — the ONLY code that moves money (context.md §4 "Money integrity").
 *
 * Double-entry ledger: every txn is a set of entries that sum to zero.
 *   accounts: 'user:<id>' (has a cached balance in `wallets`), 'escrow:<matchId>', 'house'
 *
 * Guarantees:
 *  - Atomic: each operation is one DB transaction; any failure rolls back everything.
 *  - No overdraft: wallet debits are conditional updates (`balance + delta >= 0`), backed by a CHECK.
 *  - Idempotent: every txn has a unique idempotency key; replaying it is a no-op.
 *  - Settle once: payout and refund share the key `settle:<matchId>`, so a match can't be both.
 *  - No deadlocks between holds: wallet rows are always locked in a fixed (sorted) order.
 *  - Audited: money only moves inside `wallet.transaction()`, which emits one audit record per
 *    applied txn AFTER the DB commits (a rolled-back transfer never appears in the audit log).
 */
import { SIGNUP_BONUS_CENTS } from '@jnp/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Db, Executor, Tx } from '../db/client';
import { ledgerEntries, ledgerTxns, wallets } from '../db/schema';

export const accounts = {
  user: (userId: string) => `user:${userId}`,
  escrow: (matchId: string) => `escrow:${matchId}`,
  house: 'house',
} as const;

const USER_PREFIX = 'user:';

type TxnKind = (typeof ledgerTxns.$inferInsert)['kind'];

export interface LedgerEntryInput {
  account: string;
  amountCents: number;
}

export interface PostTxnInput {
  kind: TxnKind;
  idempotencyKey: string;
  matchId?: string | null;
  entries: LedgerEntryInput[];
}

export interface PostTxnResult {
  /** false when this idempotency key was already applied (nothing changed). */
  applied: boolean;
  txnId: string;
  /** New balance of every user wallet touched (empty when not applied). */
  balances: Map<string, number>;
}

export interface Stake {
  userId: string;
  cents: number;
}

export class InsufficientFundsError extends Error {
  readonly code = 'INSUFFICIENT_FUNDS' as const;
  constructor(readonly userId: string) {
    super(`Insufficient funds for user ${userId}`);
    this.name = 'InsufficientFundsError';
  }
}

/** A bug or corrupted state — never a normal user-facing condition. */
export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** One committed ledger txn, for the structured audit log. */
export interface MoneyAuditRecord {
  txnId: string;
  kind: TxnKind;
  idempotencyKey: string;
  matchId: string | null;
  entries: LedgerEntryInput[];
  /** New cached balance of each user wallet touched. */
  balances: Record<string, number>;
}

export interface WalletOptions {
  /** Receives every committed money txn (e.g. a structured logger). */
  audit?: (record: MoneyAuditRecord) => void;
}

export class WalletService {
  /** Audit records of each open money transaction, flushed on commit. */
  private readonly pendingAudit = new WeakMap<Tx, MoneyAuditRecord[]>();
  private readonly audit: (record: MoneyAuditRecord) => void;

  constructor(
    private readonly db: Db,
    options: WalletOptions = {},
  ) {
    this.audit = options.audit ?? (() => {});
  }

  /**
   * Runs `fn` in a DB transaction that may move money. This is the ONLY way to get a `tx`
   * that `postTxn` accepts. Audit records are emitted after the commit succeeds.
   */
  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const records: MoneyAuditRecord[] = [];
    const result = await this.db.transaction(async (tx) => {
      this.pendingAudit.set(tx, records);
      return fn(tx);
    });
    for (const r of records) this.audit(r);
    return result;
  }

  // ── Queries ────────────────────────────────────────────────────────────

  async getBalance(userId: string, exec: Executor = this.db): Promise<number | null> {
    const [row] = await exec
      .select({ balance: wallets.balanceCents })
      .from(wallets)
      .where(eq(wallets.userId, userId));
    return row?.balance ?? null;
  }

  /** Current balance of a non-wallet account (escrow, house), derived from the ledger. */
  async accountBalance(account: string, exec: Executor = this.db): Promise<number> {
    const [row] = await exec
      .select({ total: sql<string | null>`sum(${ledgerEntries.amountCents})` })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.account, account));
    return Number(row?.total ?? 0);
  }

  // ── Operations ─────────────────────────────────────────────────────────

  /** Creates the wallet and grants the signup bonus. Call inside the signup transaction. */
  async openAccount(tx: Tx, userId: string): Promise<number> {
    await tx.insert(wallets).values({ userId, balanceCents: 0 });
    const result = await this.postTxn(tx, {
      kind: 'signup_bonus',
      idempotencyKey: `signup:${userId}`,
      entries: [
        { account: accounts.house, amountCents: -SIGNUP_BONUS_CENTS },
        { account: accounts.user(userId), amountCents: SIGNUP_BONUS_CENTS },
      ],
    });
    return result.balances.get(userId) ?? SIGNUP_BONUS_CENTS;
  }

  /**
   * Escrows every stake for a match in ONE txn: either all players are debited or none are.
   * Throws InsufficientFundsError (and changes nothing) if any player can't cover their stake.
   */
  async holdWagers(matchId: string, stakes: Stake[], tx?: Tx): Promise<PostTxnResult> {
    if (stakes.length === 0) throw new LedgerError('holdWagers needs at least one stake');
    if (new Set(stakes.map((s) => s.userId)).size !== stakes.length) {
      throw new LedgerError('holdWagers: duplicate user in stakes');
    }
    for (const s of stakes) assertPositiveCents(s.cents, 'stake');
    const total = stakes.reduce((sum, s) => sum + s.cents, 0);

    return this.inTx(tx, (t) =>
      this.postTxn(t, {
        kind: 'wager_hold',
        idempotencyKey: `hold:${matchId}`,
        matchId,
        entries: [
          ...stakes.map((s) => ({ account: accounts.user(s.userId), amountCents: -s.cents })),
          { account: accounts.escrow(matchId), amountCents: total },
        ],
      }),
    );
  }

  /** Pays the whole escrowed pot to the winner. No-op if the match was already settled. */
  async payout(matchId: string, winnerId: string, tx?: Tx): Promise<PostTxnResult> {
    return this.inTx(tx, async (t) => {
      const escrow = accounts.escrow(matchId);
      const pot = await this.accountBalance(escrow, t);
      const settled = await this.findTxn(t, settleKey(matchId));
      if (settled) return { applied: false, txnId: settled, balances: new Map() };
      if (pot <= 0) throw new LedgerError(`payout: escrow for match ${matchId} is empty`);

      return this.postTxn(t, {
        kind: 'payout',
        idempotencyKey: settleKey(matchId),
        matchId,
        entries: [
          { account: escrow, amountCents: -pot },
          { account: accounts.user(winnerId), amountCents: pot },
        ],
      });
    });
  }

  /** Returns every player's original stake (void / crash recovery). No-op if already settled. */
  async refund(matchId: string, tx?: Tx): Promise<PostTxnResult> {
    return this.inTx(tx, async (t) => {
      const settled = await this.findTxn(t, settleKey(matchId));
      if (settled) return { applied: false, txnId: settled, balances: new Map() };

      const holdTxnId = await this.findTxn(t, `hold:${matchId}`);
      if (!holdTxnId) throw new LedgerError(`refund: no hold found for match ${matchId}`);

      const holdEntries = await t
        .select({ account: ledgerEntries.account, amountCents: ledgerEntries.amountCents })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.txnId, holdTxnId));

      const escrow = accounts.escrow(matchId);
      const stakes = holdEntries.filter((e) => e.account.startsWith(USER_PREFIX));
      const total = stakes.reduce((sum, e) => sum - e.amountCents, 0);
      const pot = await this.accountBalance(escrow, t);
      if (pot !== total) {
        throw new LedgerError(`refund: escrow ${pot} does not match held stakes ${total}`);
      }

      return this.postTxn(t, {
        kind: 'refund',
        idempotencyKey: settleKey(matchId),
        matchId,
        entries: [
          { account: escrow, amountCents: -total },
          ...stakes.map((e) => ({ account: e.account, amountCents: -e.amountCents })),
        ],
      });
    });
  }

  // ── Core ───────────────────────────────────────────────────────────────

  /** Applies one balanced ledger txn. Must run inside `wallet.transaction()`. */
  async postTxn(tx: Tx, input: PostTxnInput): Promise<PostTxnResult> {
    const audit = this.pendingAudit.get(tx);
    if (!audit) throw new LedgerError('Money can only move inside wallet.transaction()');
    validateEntries(input.entries);

    const [inserted] = await tx
      .insert(ledgerTxns)
      .values({
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        matchId: input.matchId ?? null,
      })
      .onConflictDoNothing({ target: ledgerTxns.idempotencyKey })
      .returning({ id: ledgerTxns.id });

    if (!inserted) {
      const existing = await this.findTxn(tx, input.idempotencyKey);
      if (!existing) throw new LedgerError(`txn ${input.idempotencyKey} vanished`);
      return { applied: false, txnId: existing, balances: new Map() };
    }

    // Update cached wallet balances in a fixed order so concurrent txns never deadlock.
    const balances = new Map<string, number>();
    const walletEntries = input.entries
      .filter((e) => e.account.startsWith(USER_PREFIX))
      .sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));

    for (const entry of walletEntries) {
      const userId = entry.account.slice(USER_PREFIX.length);
      const [row] = await tx
        .update(wallets)
        .set({
          balanceCents: sql`${wallets.balanceCents} + ${entry.amountCents}`,
          updatedAt: sql`now()`,
        })
        .where(
          and(eq(wallets.userId, userId), sql`${wallets.balanceCents} + ${entry.amountCents} >= 0`),
        )
        .returning({ balance: wallets.balanceCents });

      if (!row) {
        if (entry.amountCents < 0) throw new InsufficientFundsError(userId);
        throw new LedgerError(`wallet missing for user ${userId}`);
      }
      balances.set(userId, row.balance);
    }

    await tx.insert(ledgerEntries).values(
      input.entries.map((e) => ({
        txnId: inserted.id,
        account: e.account,
        amountCents: e.amountCents,
      })),
    );

    audit.push({
      txnId: inserted.id,
      kind: input.kind,
      idempotencyKey: input.idempotencyKey,
      matchId: input.matchId ?? null,
      entries: input.entries,
      balances: Object.fromEntries(balances),
    });
    return { applied: true, txnId: inserted.id, balances };
  }

  private async findTxn(exec: Executor, idempotencyKey: string): Promise<string | null> {
    const [row] = await exec
      .select({ id: ledgerTxns.id })
      .from(ledgerTxns)
      .where(eq(ledgerTxns.idempotencyKey, idempotencyKey));
    return row?.id ?? null;
  }

  private inTx<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : this.transaction(fn);
  }
}

const settleKey = (matchId: string) => `settle:${matchId}`;

function assertPositiveCents(cents: number, label: string) {
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new LedgerError(`${label} must be a positive integer number of cents, got ${cents}`);
  }
}

function validateEntries(entries: LedgerEntryInput[]) {
  if (entries.length < 2) throw new LedgerError('a txn needs at least two entries');
  let sum = 0;
  const seen = new Set<string>();
  for (const e of entries) {
    if (!Number.isSafeInteger(e.amountCents) || e.amountCents === 0) {
      throw new LedgerError(`invalid entry amount ${e.amountCents}`);
    }
    if (seen.has(e.account)) throw new LedgerError(`duplicate account ${e.account} in txn`);
    seen.add(e.account);
    sum += e.amountCents;
  }
  if (sum !== 0) throw new LedgerError(`unbalanced txn: entries sum to ${sum}`);
}
