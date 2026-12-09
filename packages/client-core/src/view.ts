/**
 * View-models: plain data any renderer can draw (React DOM today, PixiJS later).
 * No rendering decisions here — just "what is true right now", computed against server time.
 */
import type { Card, PublicPlayer } from '@jnp/shared';
import type { ClientMatch, MatchResult, RoundReveal } from './match';

export type MatchPhase =
  /** "Match found" screen before round 1 opens. */
  | 'intro'
  /** Your turn to pick. */
  | 'picking'
  /** You locked in (or time is up); waiting for the round to resolve. */
  | 'waiting'
  /** Showing the last round's cards before the next round opens. */
  | 'revealing'
  | 'ended';

export interface MatchView {
  matchId: string;
  opponent: PublicPlayer;
  wagerCents: number;
  potCents: number;
  heartsMax: number;
  round: number;
  hearts: { me: number; opp: number };
  phase: MatchPhase;
  /** Whole seconds left to pick (null outside picking/waiting). */
  secondsLeft: number | null;
  /** 0..1 of the round time remaining, for progress bars. */
  timeFraction: number | null;
  myPick: Card | null;
  oppLocked: boolean;
  canPick: boolean;
  /** Last round's reveal (shown during revealing/ended). */
  reveal: RoundReveal | null;
  result: MatchResult | null;
}

export function selectMatchView(match: ClientMatch, serverNow: number): MatchView {
  const { opensAt, deadline } = match;
  const roundResolved = match.lastReveal !== null && match.lastReveal.round === match.round;

  let phase: MatchPhase;
  if (match.result) phase = 'ended';
  else if (match.round === 0 || opensAt === null) phase = 'intro';
  else if (roundResolved) phase = 'revealing';
  else if (serverNow < opensAt) phase = match.lastReveal ? 'revealing' : 'intro';
  else if (match.myPick || (deadline !== null && serverNow > deadline)) phase = 'waiting';
  else phase = 'picking';

  const timed =
    (phase === 'picking' || phase === 'waiting') && opensAt !== null && deadline !== null;
  const msLeft = timed ? Math.max(0, deadline! - serverNow) : null;
  const total = timed ? deadline! - opensAt! : null;

  return {
    matchId: match.matchId,
    opponent: match.opponent,
    wagerCents: match.wagerCents,
    potCents: match.potCents,
    heartsMax: match.heartsMax,
    round: match.round,
    hearts: match.hearts,
    phase,
    secondsLeft: msLeft === null ? null : Math.ceil(msLeft / 1000),
    timeFraction: msLeft === null || !total ? null : Math.min(1, msLeft / total),
    myPick: match.myPick,
    oppLocked: match.oppLocked,
    canPick: phase === 'picking',
    reveal: phase === 'revealing' || phase === 'ended' ? match.lastReveal : null,
    result: match.result,
  };
}
