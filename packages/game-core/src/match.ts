/**
 * Match engine — a pure, deterministic state machine.
 *
 *   step(state, event, rng) → { ok: true, state, effects } | { ok: false, state, reason }
 *
 * - No I/O, no timers, no clock: time arrives as `now` on each event.
 * - No ambient randomness: the timeout random card comes from the injected `rng`.
 * - Never mutates its input. A rejected event returns the same state object unchanged.
 *
 * The server's MatchService owns the socket, the DB and the timers. It feeds events in and
 * carries out the effects that come back (broadcast, persist, schedule `resolveAt`, settle).
 *
 * Round timeline:
 *   opensAt ──── roundMs ────▶ deadline ── graceMs ──▶ resolveAt
 *   picks accepted from opensAt until resolveAt (grace absorbs network latency);
 *   the server fires `deadline` at resolveAt, auto-picking a random card for anyone not locked in.
 */
import {
  AFK_AUTO_PICK_LIMIT,
  HEARTS_DEFAULT,
  HEARTS_MAX,
  HEARTS_MIN,
  MATCH_INTRO_MS,
  ROUND_GRACE_MS,
  ROUND_MS,
  ROUND_REVEAL_MS,
  type Card,
} from '@jnp/shared';
import { randomCard, type Rng } from './rng';
import { resolveCards } from './rules';

// ── Seats ────────────────────────────────────────────────────────────────

export type Seat = 'p1' | 'p2';
export const SEATS: readonly Seat[] = ['p1', 'p2'];
export const otherSeat = (seat: Seat): Seat => (seat === 'p1' ? 'p2' : 'p1');

export interface Pair<T> {
  readonly p1: T;
  readonly p2: T;
}
const pair = <T>(p1: T, p2: T): Pair<T> => ({ p1, p2 });
const mapPair = <T, U>(p: Pair<T>, fn: (value: T, seat: Seat) => U): Pair<U> =>
  pair(fn(p.p1, 'p1'), fn(p.p2, 'p2'));

// ── Config ───────────────────────────────────────────────────────────────

export interface MatchConfig {
  readonly hearts: number;
  readonly roundMs: number;
  readonly graceMs: number;
  readonly introMs: number;
  readonly revealMs: number;
  /** Consecutive auto-picks that forfeit the match. */
  readonly afkLimit: number;
}

export const DEFAULT_MATCH_CONFIG: MatchConfig = {
  hearts: HEARTS_DEFAULT,
  roundMs: ROUND_MS,
  graceMs: ROUND_GRACE_MS,
  introMs: MATCH_INTRO_MS,
  revealMs: ROUND_REVEAL_MS,
  afkLimit: AFK_AUTO_PICK_LIMIT,
};

export class InvalidMatchConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMatchConfigError';
  }
}

export function createMatchConfig(overrides: Partial<MatchConfig> = {}): MatchConfig {
  const config = { ...DEFAULT_MATCH_CONFIG, ...overrides };
  const intIn = (name: keyof MatchConfig, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const v = config[name];
    if (!Number.isInteger(v) || v < min || v > max) {
      throw new InvalidMatchConfigError(`${name} must be an integer in [${min}, ${max}], got ${v}`);
    }
  };
  intIn('hearts', HEARTS_MIN, HEARTS_MAX);
  intIn('roundMs', 1);
  intIn('graceMs', 0);
  intIn('introMs', 0);
  intIn('revealMs', 0);
  intIn('afkLimit', 1);
  return config;
}

// ── State ────────────────────────────────────────────────────────────────

export interface RoundState {
  readonly number: number;
  readonly opensAt: number;
  readonly deadline: number;
  /** When the server resolves the round if not everyone has locked in (deadline + grace). */
  readonly resolveAt: number;
  readonly picks: Pair<Card | null>;
}

export type EndReason = 'hearts' | 'forfeit_afk';

interface Common {
  readonly config: MatchConfig;
}
interface Live extends Common {
  readonly hearts: Pair<number>;
  /** Consecutive rounds each seat had its card auto-picked. */
  readonly afkStreak: Pair<number>;
}

export type MatchState =
  | (Common & { readonly phase: 'ready' })
  | (Live & { readonly phase: 'in_round'; readonly round: RoundState })
  | (Live & {
      readonly phase: 'ended';
      readonly roundsPlayed: number;
      /** null only when both players forfeited in the same round (→ refund). */
      readonly winner: Seat | null;
      readonly reason: EndReason;
    });

export function createMatch(config: MatchConfig = DEFAULT_MATCH_CONFIG): MatchState {
  return { phase: 'ready', config: createMatchConfig(config) };
}

// ── Events & effects ─────────────────────────────────────────────────────

export type MatchEvent =
  | { readonly type: 'start'; readonly now: number }
  | {
      readonly type: 'pick';
      readonly seat: Seat;
      readonly round: number;
      readonly card: Card;
      readonly now: number;
    }
  /** Fired by the server timer at `resolveAt`. */
  | { readonly type: 'deadline'; readonly round: number; readonly now: number };

export type MatchEffect =
  | {
      readonly type: 'round_started';
      readonly round: number;
      readonly opensAt: number;
      readonly deadline: number;
      /** Schedule the `deadline` event for this moment. */
      readonly resolveAt: number;
      readonly hearts: Pair<number>;
    }
  | { readonly type: 'pick_locked'; readonly round: number; readonly seat: Seat }
  | {
      readonly type: 'round_resolved';
      readonly round: number;
      readonly cards: Pair<Card>;
      readonly autoPicked: Pair<boolean>;
      /** null = tie */
      readonly loser: Seat | null;
      readonly hearts: Pair<number>;
    }
  | {
      readonly type: 'match_ended';
      readonly winner: Seat | null;
      readonly reason: EndReason;
      readonly hearts: Pair<number>;
      readonly rounds: number;
    };

export type RejectReason =
  | 'not_started'
  | 'already_started'
  | 'match_over'
  | 'wrong_round'
  | 'already_picked'
  | 'not_open'
  | 'too_late'
  | 'too_early';

export type StepResult =
  | { readonly ok: true; readonly state: MatchState; readonly effects: readonly MatchEffect[] }
  | { readonly ok: false; readonly state: MatchState; readonly reason: RejectReason };

// ── Reducer ──────────────────────────────────────────────────────────────

const reject = (state: MatchState, reason: RejectReason): StepResult => ({
  ok: false,
  state,
  reason,
});

export function step(state: MatchState, event: MatchEvent, rng: Rng): StepResult {
  if (event.type === 'start') {
    if (state.phase !== 'ready') return reject(state, 'already_started');
    const { hearts } = state.config;
    return openRound(
      { config: state.config, hearts: pair(hearts, hearts), afkStreak: pair(0, 0) },
      1,
      event.now + state.config.introMs,
      [],
    );
  }

  if (state.phase === 'ready') return reject(state, 'not_started');
  if (state.phase === 'ended') return reject(state, 'match_over');
  const { round } = state;
  if (event.round !== round.number) return reject(state, 'wrong_round');

  if (event.type === 'pick') {
    if (round.picks[event.seat] !== null) return reject(state, 'already_picked');
    if (event.now < round.opensAt) return reject(state, 'not_open');
    if (event.now > round.resolveAt) return reject(state, 'too_late');

    const picks = { ...round.picks, [event.seat]: event.card };
    const locked: MatchEffect = { type: 'pick_locked', round: round.number, seat: event.seat };
    if (picks.p1 === null || picks.p2 === null) {
      return { ok: true, state: { ...state, round: { ...round, picks } }, effects: [locked] };
    }
    // Both locked in: resolve immediately, skipping the rest of the countdown.
    return resolveRound(state, pair(picks.p1, picks.p2), pair(false, false), event.now, [locked]);
  }

  // event.type === 'deadline'
  if (event.now < round.deadline) return reject(state, 'too_early');
  const cards = mapPair(round.picks, (card) => card ?? randomCard(rng));
  const autoPicked = mapPair(round.picks, (card) => card === null);
  return resolveRound(state, cards, autoPicked, event.now, []);
}

function openRound(
  live: Live,
  number: number,
  opensAt: number,
  effects: MatchEffect[],
): StepResult {
  const deadline = opensAt + live.config.roundMs;
  const resolveAt = deadline + live.config.graceMs;
  const round: RoundState = { number, opensAt, deadline, resolveAt, picks: pair(null, null) };
  return {
    ok: true,
    state: { ...live, phase: 'in_round', round },
    effects: [
      ...effects,
      { type: 'round_started', round: number, opensAt, deadline, resolveAt, hearts: live.hearts },
    ],
  };
}

function resolveRound(
  state: Extract<MatchState, { phase: 'in_round' }>,
  cards: Pair<Card>,
  autoPicked: Pair<boolean>,
  now: number,
  effects: MatchEffect[],
): StepResult {
  const roundNo = state.round.number;
  const outcome = resolveCards(cards.p1, cards.p2);
  const loser: Seat | null = outcome === 'tie' ? null : otherSeat(outcome);

  const hearts = mapPair(state.hearts, (h, seat) => (seat === loser ? h - 1 : h));
  const afkStreak = mapPair(state.afkStreak, (n, seat) => (autoPicked[seat] ? n + 1 : 0));
  const live: Live = { config: state.config, hearts, afkStreak };

  const resolved: MatchEffect = {
    type: 'round_resolved',
    round: roundNo,
    cards,
    autoPicked,
    loser,
    hearts,
  };
  const all = [...effects, resolved];

  // AFK forfeit takes precedence: a player who stops playing loses even if a random card
  // happened to win them this round.
  const afk = SEATS.filter((s) => afkStreak[s] >= state.config.afkLimit);
  if (afk.length > 0) {
    const winner = afk.length === 2 ? null : otherSeat(afk[0]!);
    return end(live, roundNo, winner, 'forfeit_afk', all);
  }
  if (loser !== null && hearts[loser] === 0) {
    return end(live, roundNo, otherSeat(loser), 'hearts', all);
  }
  return openRound(live, roundNo + 1, now + state.config.revealMs, all);
}

function end(
  live: Live,
  roundsPlayed: number,
  winner: Seat | null,
  reason: EndReason,
  effects: MatchEffect[],
): StepResult {
  return {
    ok: true,
    state: { ...live, phase: 'ended', roundsPlayed, winner, reason },
    effects: [
      ...effects,
      { type: 'match_ended', winner, reason, hearts: live.hearts, rounds: roundsPlayed },
    ],
  };
}

// ── Helpers for callers ──────────────────────────────────────────────────

/** Turns a seat-indexed pair into the `{ me, opp }` shape the protocol sends to one player. */
export const forSeat = <T>(p: Pair<T>, seat: Seat): { me: T; opp: T } => ({
  me: p[seat],
  opp: p[otherSeat(seat)],
});

/** `loser`/`winner` seat → 'me' | 'opp' | null from one player's point of view. */
export const sideFor = (target: Seat | null, viewer: Seat): 'me' | 'opp' | null =>
  target === null ? null : target === viewer ? 'me' : 'opp';
