import { CARDS } from '@rps/shared';
import { describe, expect, it } from 'vitest';
import { randomCard, sequenceRng } from './rng';
import { beats, resolveCards } from './rules';

describe('resolveCards', () => {
  it.each([
    ['rock', 'scissors', 'p1'],
    ['scissors', 'paper', 'p1'],
    ['paper', 'rock', 'p1'],
    ['scissors', 'rock', 'p2'],
    ['paper', 'scissors', 'p2'],
    ['rock', 'paper', 'p2'],
  ] as const)('%s vs %s → %s', (a, b, expected) => {
    expect(resolveCards(a, b)).toBe(expected);
  });

  it('same card is a tie', () => {
    for (const c of CARDS) expect(resolveCards(c, c)).toBe('tie');
  });

  it('every card beats exactly one other card', () => {
    for (const a of CARDS) {
      expect(CARDS.filter((b) => beats(a, b))).toHaveLength(1);
    }
  });
});

describe('sequenceRng', () => {
  it('cycles and wraps negative values into range', () => {
    const rng = sequenceRng([-1, 4]);
    expect([rng.int(3), rng.int(3), rng.int(3)]).toEqual([2, 1, 2]);
  });

  it('refuses an empty sequence', () => {
    expect(() => sequenceRng([])).toThrow();
  });
});

describe('randomCard', () => {
  it('uses the injected RNG', () => {
    const rng = sequenceRng([0, 1, 2, 3]);
    expect([randomCard(rng), randomCard(rng), randomCard(rng), randomCard(rng)]).toEqual([
      'rock',
      'paper',
      'scissors',
      'rock',
    ]);
  });
});
