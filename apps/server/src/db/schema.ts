/**
 * Database schema (context.md §5). Money is integer cents in a double-entry ledger.
 *
 * Invariants enforced here by the database:
 *  - wallet balances can never go negative                     (CHECK)
 *  - a ledger txn can only be applied once                      (UNIQUE idempotency_key)
 *  - a user can be in at most one active match                  (partial UNIQUE index)
 *  - usernames are unique case-insensitively                    (UNIQUE on lower(username))
 * Enforced by WalletService (Phase 1), verified by invariant tests:
 *  - the entries of every ledger txn sum to zero
 *  - wallets.balance_cents = SUM(entries for 'user:<id>')
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  AVATARS,
  CARDS,
  HEARTS_DEFAULT,
  HEARTS_MAX,
  HEARTS_MIN,
  LOBBY_MAX_PLAYERS,
  ROUND_MS,
} from '@jnp/shared';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const cents = (name: string) => bigint(name, { mode: 'number' });

// ── Enums ────────────────────────────────────────────────────────────────
export const avatarEnum = pgEnum('avatar', AVATARS);
export const cardEnum = pgEnum('card', CARDS);
export const txnKindEnum = pgEnum('txn_kind', ['signup_bonus', 'wager_hold', 'payout', 'refund']);
export const lobbyStatusEnum = pgEnum('lobby_status', ['open', 'closed']);
export const matchSourceEnum = pgEnum('match_source', ['queue', 'lobby_challenge']);
export const matchStatusEnum = pgEnum('match_status', ['pending', 'active', 'completed', 'voided']);
export const matchEndReasonEnum = pgEnum('match_end_reason', [
  'hearts',
  'forfeit_afk',
  'void_crash',
]);

// ── Accounts ─────────────────────────────────────────────────────────────
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    avatar: avatarEnum('avatar').notNull().default('circle'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('users_username_lower_uq').on(sql`lower(${t.username})`)],
).enableRLS();

export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the session token. The raw token only ever lives in the cookie. */
    id: text('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
).enableRLS();

// ── Money ────────────────────────────────────────────────────────────────
export const wallets = pgTable(
  'wallets',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'restrict' }),
    balanceCents: cents('balance_cents').notNull().default(0),
    currency: text('currency').notNull().default('FAKE_USD'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('wallets_balance_nonnegative', sql`${t.balanceCents} >= 0`)],
).enableRLS();

export const ledgerTxns = pgTable(
  'ledger_txns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: txnKindEnum('kind').notNull(),
    /** e.g. `hold:<matchId>:<userId>`, `payout:<matchId>`, `signup:<userId>` */
    idempotencyKey: text('idempotency_key').notNull(),
    matchId: uuid('match_id').references(() => matches.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('ledger_txns_idempotency_key_uq').on(t.idempotencyKey),
    index('ledger_txns_match_idx').on(t.matchId),
  ],
).enableRLS();

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    txnId: uuid('txn_id')
      .notNull()
      .references(() => ledgerTxns.id, { onDelete: 'restrict' }),
    /** 'user:<uuid>' | 'escrow:<matchId>' | 'house' */
    account: text('account').notNull(),
    /** Signed. Entries of one txn sum to zero. */
    amountCents: cents('amount_cents').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('ledger_entries_txn_idx').on(t.txnId),
    index('ledger_entries_account_idx').on(t.account),
    check('ledger_entries_amount_nonzero', sql`${t.amountCents} <> 0`),
  ],
).enableRLS();

// ── Lobbies ──────────────────────────────────────────────────────────────
// Live membership and presence are ephemeral (memory / Redis), not stored here.
export const lobbies = pgTable(
  'lobbies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull(),
    hostId: uuid('host_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    maxPlayers: integer('max_players').notNull().default(LOBBY_MAX_PLAYERS),
    defaultHearts: integer('default_hearts').notNull().default(HEARTS_DEFAULT),
    status: lobbyStatusEnum('status').notNull().default('open'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('lobbies_slug_uq').on(t.slug),
    check(
      'lobbies_max_players_range',
      sql`${t.maxPlayers} BETWEEN 2 AND ${sql.raw(String(LOBBY_MAX_PLAYERS))}`,
    ),
    check(
      'lobbies_default_hearts_range',
      sql`${t.defaultHearts} BETWEEN ${sql.raw(String(HEARTS_MIN))} AND ${sql.raw(String(HEARTS_MAX))}`,
    ),
  ],
).enableRLS();

// ── Matches ──────────────────────────────────────────────────────────────
export const matches = pgTable(
  'matches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: matchSourceEnum('source').notNull(),
    lobbyId: uuid('lobby_id').references(() => lobbies.id, { onDelete: 'restrict' }),
    wagerCents: cents('wager_cents').notNull(),
    potCents: cents('pot_cents').notNull(),
    hearts: integer('hearts').notNull(),
    roundMs: integer('round_ms').notNull().default(ROUND_MS),
    status: matchStatusEnum('status').notNull().default('pending'),
    winnerId: uuid('winner_id').references(() => users.id, { onDelete: 'restrict' }),
    endReason: matchEndReasonEnum('end_reason'),
    createdAt: createdAt(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('matches_status_idx').on(t.status),
    check('matches_wager_positive', sql`${t.wagerCents} > 0`),
    check('matches_pot_is_two_wagers', sql`${t.potCents} = ${t.wagerCents} * 2`),
    check(
      'matches_hearts_range',
      sql`${t.hearts} BETWEEN ${sql.raw(String(HEARTS_MIN))} AND ${sql.raw(String(HEARTS_MAX))}`,
    ),
  ],
).enableRLS();

export const matchPlayers = pgTable(
  'match_players',
  {
    matchId: uuid('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    seat: smallint('seat').notNull(),
    heartsLeft: integer('hearts_left').notNull(),
    /** True while the match is pending/active. Cleared at settlement or void. */
    isActive: boolean('is_active').notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.matchId, t.userId] }),
    unique('match_players_seat_uq').on(t.matchId, t.seat),
    uniqueIndex('match_players_one_active_per_user')
      .on(t.userId)
      .where(sql`${t.isActive}`),
    check('match_players_seat_valid', sql`${t.seat} IN (1, 2)`),
    check('match_players_hearts_nonnegative', sql`${t.heartsLeft} >= 0`),
  ],
).enableRLS();

export const matchRounds = pgTable(
  'match_rounds',
  {
    matchId: uuid('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'restrict' }),
    roundNo: integer('round_no').notNull(),
    cardP1: cardEnum('card_p1').notNull(),
    cardP2: cardEnum('card_p2').notNull(),
    /** True when the server picked a random card because the player timed out. */
    autoPickedP1: boolean('auto_picked_p1').notNull().default(false),
    autoPickedP2: boolean('auto_picked_p2').notNull().default(false),
    /** null = tie */
    loserSeat: smallint('loser_seat'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.matchId, t.roundNo] }),
    check('match_rounds_loser_seat_valid', sql`${t.loserSeat} IS NULL OR ${t.loserSeat} IN (1, 2)`),
  ],
).enableRLS();
