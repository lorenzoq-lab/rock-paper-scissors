/**
 * Property tests: fast-check generates random configs, random event sequences (including
 * out-of-order, late, early, duplicate and wrong-round events) and random RNG output, then
 * checks the engine's invariants after EVERY step.
 */
import { CARDS, HEARTS_MAX, HEARTS_MIN, type Card } from '@rps/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createMatch,
  createMatchConfig,
  otherSeat,
  SEATS,
  step,
  type MatchConfig,
  type MatchEffect,
  type MatchEvent,
  type MatchState,
  type Seat,
  type StepResult,
} from './match';
import { sequenceRng } from './rng';

// ── Arbitraries ──────────────────────────────────────────────────────────

const configArb = fc
  .record({
    hearts: fc.integer({ min: HEARTS_MIN, max: HEARTS_MAX }),
    roundMs: fc.integer({ min: 1, max: 20_000 }),
    graceMs: fc.integer({ min: 0, max: 1_000 }),
    introMs: fc.integer({ min: 0, max: 3_000 }),
    revealMs: fc.integer({ min: 0, max: 3_000 }),
    afkLimit: fc.integer({ min: 1, max: 5 }),
  })
  .map((c) => createMatchConfig(c));

const cardArb = fc.constantFrom<Card>(...CARDS);
const seatArb = fc.constantFrom<Seat>('p1', 'p2');
/** Mostly the current round, sometimes a stale or future one. */
const roundDeltaArb = fc.constantFrom(0, 0, 0, 0, 0, 1, -1);

type Action =
  | { kind: 'pick'; seat: Seat; card: Card; at: number; roundDelta: number }
  | { kind: 'deadline'; at: number; roundDelta: number };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('pick' as const),
      seat: seatArb,
      card: cardArb,
      /** ms relative to the round's opensAt (can be early or late) */
      at: fc.integer({ min: -2_000, max: 25_000 }),
      roundDelta: roundDeltaArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('deadline' as const),
      /** ms relative to the round's resolveAt */
      at: fc.integer({ min: -15_000, max: 2_000 }),
      roundDelta: roundDeltaArb,
    }),
  },
);

const rngValuesArb = fc.array(fc.nat({ max: 1_000 }), { minLength: 1, maxLength: 50 });

// ── Driver ───────────────────────────────────────────────────────────────

interface Trace {
  steps: { prev: MatchState; event: MatchEvent; result: StepResult }[];
  final: MatchState;
}

/** Turns abstract actions into concrete events against the current state; time never goes back. */
function drive(config: MatchConfig, actions: Action[], rngValues: number[]): Trace {
  const rng = sequenceRng(rngValues);
  let state = createMatch(config);
  let clock = 0;
  const steps: Trace['steps'] = [];

  const apply = (event: MatchEvent) => {
    const result = step(state, event, rng);
    steps.push({ prev: state, event, result });
    state = result.state;
  };

  apply({ type: 'start', now: clock });
  for (const a of actions) {
    if (state.phase !== 'in_round') break;
    const r = state.round;
    const target = a.kind === 'pick' ? r.opensAt + a.at : r.resolveAt + a.at;
    clock = Math.max(clock, target);
    const round = r.number + a.roundDelta;
    apply(
      a.kind === 'pick'
        ? { type: 'pick', seat: a.seat, card: a.card, round, now: clock }
        : { type: 'deadline', round, now: clock },
    );
  }
  return { steps, final: state };
}

// ── Invariants checked after every step ──────────────────────────────────

const heartsOf = (s: MatchState) => (s.phase === 'ready' ? null : s.hearts);

/** Written out by hand on purpose: an oracle that doesn't share code with the engine. */
const LOSER_TABLE: Record<`${Card}-${Card}`, Seat | null> = {
  'rock-rock': null,
  'rock-paper': 'p1',
  'rock-scissors': 'p2',
  'paper-rock': 'p2',
  'paper-paper': null,
  'paper-scissors': 'p1',
  'scissors-rock': 'p1',
  'scissors-paper': 'p2',
  'scissors-scissors': null,
};
const expectedLoser = (p1: Card, p2: Card) => LOSER_TABLE[`${p1}-${p2}`];

function checkStep(config: MatchConfig, prev: MatchState, event: MatchEvent, result: StepResult) {
  if (!result.ok) {
    // Rejected events change nothing — same object, not just equal.
    expect(result.state).toBe(prev);
    return;
  }
  const next = result.state;
  const effects = result.effects;
  expect(effects.length).toBeGreaterThan(0);

  // An accepted pick is for the open round, inside its window, from a seat that hadn't picked.
  if (event.type === 'pick') {
    if (prev.phase !== 'in_round') throw new Error(`pick accepted in phase ${prev.phase}`);
    expect(event.round).toBe(prev.round.number);
    expect(event.now).toBeGreaterThanOrEqual(prev.round.opensAt);
    expect(event.now).toBeLessThanOrEqual(prev.round.resolveAt);
    expect(prev.round.picks[event.seat]).toBeNull();
    expect(effects[0]).toEqual({ type: 'pick_locked', round: event.round, seat: event.seat });
  }
  if (event.type === 'deadline') {
    if (prev.phase !== 'in_round') throw new Error(`deadline accepted in phase ${prev.phase}`);
    expect(event.round).toBe(prev.round.number);
  }

  // Hearts stay within [0, config.hearts] and never go up.
  const before = heartsOf(prev);
  const after = heartsOf(next)!;
  for (const seat of SEATS) {
    expect(after[seat]).toBeGreaterThanOrEqual(0);
    expect(after[seat]).toBeLessThanOrEqual(config.hearts);
    if (before) expect(after[seat]).toBeLessThanOrEqual(before[seat]);
  }

  const resolved = effects.filter(
    (e): e is Extract<MatchEffect, { type: 'round_resolved' }> => e.type === 'round_resolved',
  );
  expect(resolved.length).toBeLessThanOrEqual(1);

  if (resolved[0] && prev.phase === 'in_round') {
    const res = resolved[0];
    // RPS rules, checked against an independent oracle (not the engine's own rules.ts).
    expect(res.loser).toBe(expectedLoser(res.cards.p1, res.cards.p2));
    // Exactly the loser lost exactly one heart; a tie costs nothing.
    for (const seat of SEATS) {
      expect(after[seat]).toBe(prev.hearts[seat] - (res.loser === seat ? 1 : 0));
    }
    // A card a player locked in is never replaced; only missing cards are auto-picked,
    // and only by the deadline.
    for (const seat of SEATS) {
      const locked =
        prev.round.picks[seat] ??
        (event.type === 'pick' && event.seat === seat ? event.card : null);
      if (locked) {
        expect(res.cards[seat]).toBe(locked);
        expect(res.autoPicked[seat]).toBe(false);
      } else {
        expect(event.type).toBe('deadline');
        expect(res.autoPicked[seat]).toBe(true);
      }
    }
    // A round resolves either when both have picked or at the deadline, never otherwise.
    if (event.type === 'deadline') expect(event.now).toBeGreaterThanOrEqual(prev.round.deadline);
  } else if (before) {
    // No resolution: hearts unchanged.
    expect(after).toEqual(before);
  }

  if (next.phase === 'in_round') {
    const r = next.round;
    expect(r.deadline - r.opensAt).toBe(config.roundMs);
    expect(r.resolveAt - r.deadline).toBe(config.graceMs);
    if (resolved.length) {
      expect(effects.at(-1)).toMatchObject({ type: 'round_started', round: r.number });
      expect(r.number).toBe((prev as { round: { number: number } }).round.number + 1);
      expect(r.picks).toEqual({ p1: null, p2: null });
    }
  }

  if (next.phase === 'ended') {
    expect(effects.at(-1)).toEqual({
      type: 'match_ended',
      winner: next.winner,
      reason: next.reason,
      hearts: next.hearts,
      rounds: next.roundsPlayed,
    });
    const { winner, reason, afkStreak, hearts } = next;
    if (reason === 'hearts') {
      expect(winner).not.toBeNull();
      expect(hearts[otherSeat(winner!)]).toBe(0);
      expect(hearts[winner!]).toBeGreaterThan(0);
      for (const s of SEATS) expect(afkStreak[s]).toBeLessThan(config.afkLimit);
    } else if (winner === null) {
      for (const s of SEATS) expect(afkStreak[s]).toBeGreaterThanOrEqual(config.afkLimit);
    } else {
      expect(afkStreak[otherSeat(winner)]).toBeGreaterThanOrEqual(config.afkLimit);
      expect(afkStreak[winner]).toBeLessThan(config.afkLimit);
    }
  }
}

// ── Properties ───────────────────────────────────────────────────────────

describe('match engine properties', () => {
  it('every step of any event sequence preserves the invariants', () => {
    fc.assert(
      fc.property(
        configArb,
        fc.array(actionArb, { maxLength: 80 }),
        rngValuesArb,
        (config, actions, rngValues) => {
          const { steps } = drive(config, actions, rngValues);
          for (const s of steps) checkStep(config, s.prev, s.event, s.result);
        },
      ),
      { numRuns: 1_000 },
    );
  });

  it('total hearts lost equals the number of decisive (non-tie) rounds', () => {
    fc.assert(
      fc.property(
        configArb,
        fc.array(actionArb, { maxLength: 80 }),
        rngValuesArb,
        (config, actions, rngValues) => {
          const { steps, final } = drive(config, actions, rngValues);
          const decisive = steps
            .flatMap((s) => (s.result.ok ? s.result.effects : []))
            .filter((e) => e.type === 'round_resolved' && e.loser !== null).length;
          const hearts = heartsOf(final)!;
          expect(2 * config.hearts - hearts.p1 - hearts.p2).toBe(decisive);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('if nobody ever picks, the match ends within afkLimit rounds', () => {
    fc.assert(
      fc.property(configArb, rngValuesArb, (config, rngValues) => {
        const deadlinesOnly: Action[] = Array.from({ length: config.afkLimit + 2 }, () => ({
          kind: 'deadline',
          at: 0,
          roundDelta: 0,
        }));
        const { final } = drive(config, deadlinesOnly, rngValues);
        expect(final.phase).toBe('ended');
        expect((final as { roundsPlayed: number }).roundsPlayed).toBeLessThanOrEqual(
          config.afkLimit,
        );
      }),
      { numRuns: 300 },
    );
  });

  it('with no ties, a match ends by hearts within 2·hearts − 1 rounds', () => {
    const decisiveRound = fc
      .tuple(cardArb, cardArb)
      .filter(([a, b]) => a !== b)
      .map(([p1, p2]) => ({ p1, p2 }));

    fc.assert(
      fc.property(
        configArb,
        fc.array(decisiveRound, { minLength: 9, maxLength: 9 }),
        (config, rounds) => {
          const actions: Action[] = rounds.flatMap((r) => [
            { kind: 'pick', seat: 'p1', card: r.p1, at: 0, roundDelta: 0 },
            { kind: 'pick', seat: 'p2', card: r.p2, at: 1, roundDelta: 0 },
          ]);
          const { final } = drive(config, actions, [0]);
          expect(final).toMatchObject({ phase: 'ended', reason: 'hearts' });
          expect((final as { roundsPlayed: number }).roundsPlayed).toBeLessThanOrEqual(
            2 * config.hearts - 1,
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it('is deterministic: same config, events and RNG → identical results', () => {
    fc.assert(
      fc.property(
        configArb,
        fc.array(actionArb, { maxLength: 60 }),
        rngValuesArb,
        (config, actions, rngValues) => {
          expect(drive(config, actions, rngValues)).toEqual(drive(config, actions, rngValues));
        },
      ),
      { numRuns: 200 },
    );
  });
});
