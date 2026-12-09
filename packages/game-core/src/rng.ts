import { CARDS, type Card } from '@jnp/shared';

/**
 * Injected randomness. The server passes a crypto-backed implementation;
 * tests pass a deterministic one. game-core never calls Math.random.
 */
export interface Rng {
  /** Integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
}

export const randomCard = (rng: Rng): Card => CARDS[rng.int(CARDS.length)]!;

/** Deterministic RNG for tests: returns the given values in order, cycling. */
export function sequenceRng(values: readonly number[]): Rng {
  if (values.length === 0) throw new Error('sequenceRng needs at least one value');
  let i = 0;
  return {
    int(maxExclusive) {
      const v = values[i++ % values.length]!;
      return ((v % maxExclusive) + maxExclusive) % maxExclusive;
    },
  };
}
