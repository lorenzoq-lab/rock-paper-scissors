/**
 * Ledger audit. Returns every violation found; an empty list means the books balance.
 * Used by tests now; later by a periodic job and an admin endpoint.
 */
import { sql } from 'drizzle-orm';
import { queryRows, type Executor } from '../db/client';

export interface LedgerViolation {
  rule: 'txn_unbalanced' | 'wallet_mismatch' | 'escrow_negative';
  detail: string;
}

export async function checkLedgerInvariants(exec: Executor): Promise<LedgerViolation[]> {
  const violations: LedgerViolation[] = [];

  const unbalanced = await queryRows<{ txn_id: string; total: string }>(
    exec,
    sql`SELECT txn_id, sum(amount_cents)::text AS total
        FROM ledger_entries GROUP BY txn_id HAVING sum(amount_cents) <> 0`,
  );
  for (const r of unbalanced) {
    violations.push({ rule: 'txn_unbalanced', detail: `txn ${r.txn_id} sums to ${r.total}` });
  }

  const mismatched = await queryRows<{ user_id: string; balance: string; ledger: string }>(
    exec,
    sql`SELECT w.user_id, w.balance_cents::text AS balance,
               coalesce(sum(e.amount_cents), 0)::text AS ledger
        FROM wallets w
        LEFT JOIN ledger_entries e ON e.account = 'user:' || w.user_id::text
        GROUP BY w.user_id, w.balance_cents
        HAVING w.balance_cents <> coalesce(sum(e.amount_cents), 0)`,
  );
  for (const r of mismatched) {
    violations.push({
      rule: 'wallet_mismatch',
      detail: `user ${r.user_id}: wallet ${r.balance} ≠ ledger ${r.ledger}`,
    });
  }

  const negativeEscrow = await queryRows<{ account: string; total: string }>(
    exec,
    sql`SELECT account, sum(amount_cents)::text AS total
        FROM ledger_entries WHERE account LIKE 'escrow:%'
        GROUP BY account HAVING sum(amount_cents) < 0`,
  );
  for (const r of negativeEscrow) {
    violations.push({ rule: 'escrow_negative', detail: `${r.account} is ${r.total}` });
  }

  return violations;
}
