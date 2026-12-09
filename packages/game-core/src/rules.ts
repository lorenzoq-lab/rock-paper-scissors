import type { Card } from '@rps/shared';

const BEATS: Readonly<Record<Card, Card>> = {
  rock: 'scissors',
  paper: 'rock',
  scissors: 'paper',
};

/** True when `a` beats `b`. */
export const beats = (a: Card, b: Card): boolean => BEATS[a] === b;

export type RoundOutcome = 'p1' | 'p2' | 'tie';

/** Standard RPS resolution. Returns the seat that wins the round. */
export function resolveCards(p1: Card, p2: Card): RoundOutcome {
  if (p1 === p2) return 'tie';
  return beats(p1, p2) ? 'p1' : 'p2';
}
