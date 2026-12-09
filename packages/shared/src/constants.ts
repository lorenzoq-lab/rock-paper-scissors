/**
 * Game and economy constants. Single source of truth for client and server.
 * All money is integer cents.
 */

export const CARDS = ['rock', 'paper', 'scissors'] as const;
export type Card = (typeof CARDS)[number];

export const AVATARS = ['circle', 'triangle', 'square'] as const;
export type Avatar = (typeof AVATARS)[number];

// ── Economy ──────────────────────────────────────────────────────────────
export const SIGNUP_BONUS_CENTS = 5_000; // $50
export const QUEUE_POOLS_CENTS = [500, 1_000, 1_500] as const; // $5, $10, $15
export type QueuePoolCents = (typeof QUEUE_POOLS_CENTS)[number];

// Lobby challenges: $1–$50 in whole dollars (confirmed 2026-12-06).
export const CHALLENGE_WAGER_MIN_CENTS = 100; // $1
export const CHALLENGE_WAGER_MAX_CENTS = 5_000; // $50
export const CHALLENGE_WAGER_STEP_CENTS = 100; // whole dollars

// ── Match rules ──────────────────────────────────────────────────────────
export const HEARTS_MIN = 3;
export const HEARTS_MAX = 5;
export const HEARTS_DEFAULT = 3;
export const QUEUE_MATCH_HEARTS = HEARTS_DEFAULT; // pending decision (open question #2)

export const ROUND_MS = 10_000;
/** Extra time the server waits past the deadline to absorb network latency. */
export const ROUND_GRACE_MS = 250;
/** Consecutive auto-picked (random) cards that forfeit the match. */
export const AFK_AUTO_PICK_LIMIT = 3;
/** Pause before round 1 opens ("match found" screen). */
export const MATCH_INTRO_MS = 1_500;
/** Pause after a round resolves so players see the reveal before the next round opens. */
export const ROUND_REVEAL_MS = 2_000;

// ── Lobbies & challenges ─────────────────────────────────────────────────
export const LOBBY_MAX_PLAYERS = 8;
export const CHALLENGE_TTL_MS = 30_000;

// ── Realtime ─────────────────────────────────────────────────────────────
export const QUEUE_COUNTS_THROTTLE_MS = 500;
export const WS_PATH = '/ws';
export const MAX_WS_MESSAGE_BYTES = 4_096;

// ── Accounts ─────────────────────────────────────────────────────────────
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 20;
export const USERNAME_PATTERN = /^[a-zA-Z0-9_]+$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
