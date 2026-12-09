import type { Card } from '@jnp/shared';
import { describe, expect, it } from 'vitest';
import {
  createMatch,
  createMatchConfig,
  DEFAULT_MATCH_CONFIG,
  forSeat,
  InvalidMatchConfigError,
  sideFor,
  step,
  type MatchConfig,
  type MatchEffect,
  type MatchEvent,
  type MatchState,
  type Seat,
  type StepResult,
} from './match';
import { sequenceRng, type Rng } from './rng';

// Card indices for sequenceRng: 0 = rock, 1 = paper, 2 = scissors
const ROCK = 0;
const PAPER = 1;
const SCISSORS = 2;

const CFG = createMatchConfig({
  hearts: 3,
  introMs: 1_000,
  roundMs: 10_000,
  graceMs: 250,
  revealMs: 2_000,
  afkLimit: 3,
});
// Round 1 timeline when started at t=0:
const OPENS = 1_000;
const DEADLINE = 11_000;
const RESOLVE_AT = 11_250;

const noRng: Rng = {
  int() {
    throw new Error('RNG must not be used here');
  },
};

function ok(r: StepResult) {
  if (!r.ok) throw new Error(`expected ok, got rejected: ${r.reason}`);
  return r;
}

function started(config: MatchConfig = CFG) {
  return ok(step(createMatch(config), { type: 'start', now: 0 }, noRng)).state;
}

/** Current round info of an in-progress match. */
function round(state: MatchState) {
  if (state.phase !== 'in_round') throw new Error(`not in a round: ${state.phase}`);
  return state.round;
}

const pick = (seat: Seat, card: Card, r: number, now: number): MatchEvent => ({
  type: 'pick',
  seat,
  card,
  round: r,
  now,
});

/** Both players pick in the current round, at its opening time. */
function playRound(state: MatchState, p1: Card, p2: Card) {
  const { number, opensAt } = round(state);
  const a = ok(step(state, pick('p1', p1, number, opensAt), noRng));
  return ok(step(a.state, pick('p2', p2, number, opensAt + 1), noRng));
}

/** Nobody (or only `p1Card`'s player) picks; the deadline fires at resolveAt. */
function timeoutRound(state: MatchState, rng: Rng, p1Card?: Card) {
  const r = round(state);
  let s = state;
  if (p1Card) s = ok(step(s, pick('p1', p1Card, r.number, r.opensAt), noRng)).state;
  return ok(step(s, { type: 'deadline', round: r.number, now: r.resolveAt }, rng));
}

const effectTypes = (effects: readonly MatchEffect[]) => effects.map((e) => e.type);

describe('config', () => {
  it('defaults come from shared constants', () => {
    expect(createMatchConfig()).toEqual(DEFAULT_MATCH_CONFIG);
    expect(DEFAULT_MATCH_CONFIG).toMatchObject({ hearts: 3, roundMs: 10_000, afkLimit: 3 });
  });

  it.each([3, 4, 5])('accepts %i hearts', (hearts) => {
    expect(createMatchConfig({ hearts }).hearts).toBe(hearts);
  });

  it.each([
    { hearts: 2 },
    { hearts: 6 },
    { hearts: 3.5 },
    { roundMs: 0 },
    { graceMs: -1 },
    { introMs: -1 },
    { revealMs: Number.NaN },
    { afkLimit: 0 },
  ])('rejects %o', (bad) => {
    expect(() => createMatchConfig(bad)).toThrow(InvalidMatchConfigError);
    expect(() => createMatch({ ...DEFAULT_MATCH_CONFIG, ...bad })).toThrow(InvalidMatchConfigError);
  });
});

describe('start', () => {
  it('opens round 1 after the intro, with full hearts', () => {
    const r = ok(step(createMatch(CFG), { type: 'start', now: 0 }, noRng));
    expect(r.effects).toEqual([
      {
        type: 'round_started',
        round: 1,
        opensAt: OPENS,
        deadline: DEADLINE,
        resolveAt: RESOLVE_AT,
        hearts: { p1: 3, p2: 3 },
      },
    ]);
    expect(r.state).toMatchObject({ phase: 'in_round', hearts: { p1: 3, p2: 3 } });
  });

  it('uses the configured hearts', () => {
    expect(started(createMatchConfig({ ...CFG, hearts: 5 }))).toMatchObject({
      hearts: { p1: 5, p2: 5 },
    });
  });

  it('cannot start twice', () => {
    const s = started();
    expect(step(s, { type: 'start', now: 5 }, noRng)).toEqual({
      ok: false,
      state: s,
      reason: 'already_started',
    });
  });

  it('rejects picks and deadlines before start', () => {
    const s = createMatch(CFG);
    expect(step(s, pick('p1', 'rock', 1, OPENS), noRng)).toMatchObject({ reason: 'not_started' });
    expect(step(s, { type: 'deadline', round: 1, now: RESOLVE_AT }, noRng)).toMatchObject({
      reason: 'not_started',
    });
  });
});

describe('picking', () => {
  it('locks one pick without resolving or revealing it', () => {
    const r = ok(step(started(), pick('p1', 'rock', 1, OPENS + 500), noRng));
    expect(r.effects).toEqual([{ type: 'pick_locked', round: 1, seat: 'p1' }]);
    expect(round(r.state).picks).toEqual({ p1: 'rock', p2: null });
  });

  it('resolves immediately when both lock in early (skips the countdown)', () => {
    const s = ok(step(started(), pick('p1', 'rock', 1, 2_000), noRng)).state;
    const r = ok(step(s, pick('p2', 'scissors', 1, 3_000), noRng));

    expect(effectTypes(r.effects)).toEqual(['pick_locked', 'round_resolved', 'round_started']);
    expect(r.effects[1]).toEqual({
      type: 'round_resolved',
      round: 1,
      cards: { p1: 'rock', p2: 'scissors' },
      autoPicked: { p1: false, p2: false },
      loser: 'p2',
      hearts: { p1: 3, p2: 2 },
    });
    // Next round opens after the reveal pause, timed from the resolution — not the old deadline.
    expect(r.effects[2]).toMatchObject({
      round: 2,
      opensAt: 3_000 + 2_000,
      deadline: 5_000 + 10_000,
      resolveAt: 15_000 + 250,
      hearts: { p1: 3, p2: 2 },
    });
  });

  it('a tie costs no hearts', () => {
    const r = playRound(started(), 'paper', 'paper');
    expect(r.effects[1]).toMatchObject({ type: 'round_resolved', loser: null });
    expect(r.state).toMatchObject({ hearts: { p1: 3, p2: 3 } });
  });

  it.each<[Card, Card, Seat]>([
    ['rock', 'scissors', 'p2'],
    ['scissors', 'paper', 'p2'],
    ['paper', 'rock', 'p2'],
    ['scissors', 'rock', 'p1'],
    ['paper', 'scissors', 'p1'],
    ['rock', 'paper', 'p1'],
  ])('%s vs %s → %s loses a heart', (c1, c2, loser) => {
    const r = playRound(started(), c1, c2);
    expect(r.effects[1]).toMatchObject({ loser });
    expect((r.state as { hearts: Record<Seat, number> }).hearts[loser]).toBe(2);
  });

  it('a locked pick cannot be changed', () => {
    const s = ok(step(started(), pick('p1', 'rock', 1, OPENS), noRng)).state;
    const r = step(s, pick('p1', 'paper', 1, OPENS + 1), noRng);
    expect(r).toEqual({ ok: false, state: s, reason: 'already_picked' });
  });

  it('rejects picks before the round opens', () => {
    const s = started();
    expect(step(s, pick('p1', 'rock', 1, OPENS - 1), noRng)).toMatchObject({ reason: 'not_open' });
  });

  it('accepts picks during the grace period, rejects after it', () => {
    const s = started();
    expect(step(s, pick('p1', 'rock', 1, DEADLINE + 100), noRng).ok).toBe(true);
    expect(step(s, pick('p1', 'rock', 1, RESOLVE_AT), noRng).ok).toBe(true);
    expect(step(s, pick('p1', 'rock', 1, RESOLVE_AT + 1), noRng)).toMatchObject({
      reason: 'too_late',
    });
  });

  it('rejects picks for another round', () => {
    const s = started();
    expect(step(s, pick('p1', 'rock', 2, OPENS), noRng)).toMatchObject({ reason: 'wrong_round' });
    expect(step(s, pick('p1', 'rock', 0, OPENS), noRng)).toMatchObject({ reason: 'wrong_round' });
  });
});

describe('timeouts → random card', () => {
  it('auto-picks a random card for the player who did not lock in', () => {
    const r = timeoutRound(started(), sequenceRng([PAPER]), 'scissors');
    expect(r.effects[0]).toEqual({
      type: 'round_resolved',
      round: 1,
      cards: { p1: 'scissors', p2: 'paper' },
      autoPicked: { p1: false, p2: true },
      loser: 'p2',
      hearts: { p1: 3, p2: 2 },
    });
  });

  it('auto-picks for both players when neither locked in', () => {
    const r = timeoutRound(started(), sequenceRng([ROCK, SCISSORS]));
    expect(r.effects[0]).toMatchObject({
      cards: { p1: 'rock', p2: 'scissors' },
      autoPicked: { p1: true, p2: true },
      loser: 'p2',
    });
  });

  it('the deadline cannot fire before the visible deadline', () => {
    const s = started();
    expect(step(s, { type: 'deadline', round: 1, now: DEADLINE - 1 }, noRng)).toMatchObject({
      reason: 'too_early',
    });
    // At the deadline itself it is allowed (the server normally waits until resolveAt).
    expect(step(s, { type: 'deadline', round: 1, now: DEADLINE }, sequenceRng([0, 0])).ok).toBe(
      true,
    );
  });

  it('a stale deadline after an early resolve is ignored', () => {
    const s = playRound(started(), 'rock', 'rock').state;
    expect(step(s, { type: 'deadline', round: 1, now: RESOLVE_AT }, noRng)).toEqual({
      ok: false,
      state: s,
      reason: 'wrong_round',
    });
  });
});

describe('ending by hearts', () => {
  it('the first player to lose all hearts loses the match', () => {
    let s = started();
    s = playRound(s, 'rock', 'scissors').state;
    s = playRound(s, 'rock', 'rock').state; // tie
    s = playRound(s, 'paper', 'rock').state;
    const last = playRound(s, 'scissors', 'paper');

    expect(effectTypes(last.effects)).toEqual(['pick_locked', 'round_resolved', 'match_ended']);
    expect(last.effects[2]).toEqual({
      type: 'match_ended',
      winner: 'p1',
      reason: 'hearts',
      hearts: { p1: 3, p2: 0 },
      rounds: 4,
    });
    expect(last.state).toMatchObject({ phase: 'ended', winner: 'p1', roundsPlayed: 4 });
  });

  it('rejects everything after the match ends', () => {
    let s = started();
    for (let i = 0; i < 3; i++) s = playRound(s, 'paper', 'scissors').state;
    expect(s).toMatchObject({ phase: 'ended', winner: 'p2' });
    expect(step(s, pick('p1', 'rock', 4, 1e9), noRng)).toMatchObject({ reason: 'match_over' });
    expect(step(s, { type: 'deadline', round: 4, now: 1e9 }, noRng)).toMatchObject({
      reason: 'match_over',
    });
    expect(step(s, { type: 'start', now: 1e9 }, noRng)).toMatchObject({
      reason: 'already_started',
    });
  });
});

describe('AFK forfeit', () => {
  it(`${CFG.afkLimit} auto-picks in a row forfeit the match`, () => {
    // p1 plays rock; p2 never picks and the RNG gives p2 rock too (ties), so hearts don't end it.
    const rng = sequenceRng([ROCK]);
    let s = started();
    s = timeoutRound(s, rng, 'rock').state;
    s = timeoutRound(s, rng, 'rock').state;
    expect(s).toMatchObject({ phase: 'in_round', afkStreak: { p1: 0, p2: 2 } });
    const r = timeoutRound(s, rng, 'rock');
    expect(r.effects.at(-1)).toEqual({
      type: 'match_ended',
      winner: 'p1',
      reason: 'forfeit_afk',
      hearts: { p1: 3, p2: 3 },
      rounds: 3,
    });
  });

  it('forfeit beats a lucky random card that would have won on hearts', () => {
    // p2 is AFK but its random paper beats p1's rock every round: p1 would hit 0 hearts in
    // round 3 — the same round p2 reaches the AFK limit. The AFK player still loses.
    const rng = sequenceRng([PAPER]);
    let s = started();
    s = timeoutRound(s, rng, 'rock').state;
    s = timeoutRound(s, rng, 'rock').state;
    const r = timeoutRound(s, rng, 'rock');
    expect(r.state).toMatchObject({
      phase: 'ended',
      winner: 'p1',
      reason: 'forfeit_afk',
      hearts: { p1: 0, p2: 3 },
    });
  });

  it('picking manually resets the streak', () => {
    const rng = sequenceRng([ROCK]);
    let s = started();
    s = timeoutRound(s, rng, 'rock').state;
    s = timeoutRound(s, rng, 'rock').state;
    s = playRound(s, 'rock', 'rock').state; // p2 is back
    expect(s).toMatchObject({ afkStreak: { p1: 0, p2: 0 } });
    s = timeoutRound(s, rng, 'rock').state;
    s = timeoutRound(s, rng, 'rock').state;
    expect(s.phase).toBe('in_round');
  });

  it('both players AFK → no winner (match is refunded)', () => {
    const rng = sequenceRng([ROCK]); // all ties
    let s = started();
    s = timeoutRound(s, rng).state;
    s = timeoutRound(s, rng).state;
    const r = timeoutRound(s, rng);
    expect(r.state).toMatchObject({ phase: 'ended', winner: null, reason: 'forfeit_afk' });
  });
});

describe('purity', () => {
  const deepFreeze = <T>(o: T): T => {
    if (o && typeof o === 'object') {
      Object.values(o).forEach(deepFreeze);
      Object.freeze(o);
    }
    return o;
  };

  it('never mutates its input state', () => {
    const s = deepFreeze(started());
    expect(() => playRound(s, 'rock', 'paper')).not.toThrow();
    expect(() => timeoutRound(s, sequenceRng([0, 1]))).not.toThrow();
  });

  it('is deterministic for the same events and RNG', () => {
    const run = () => timeoutRound(started(), sequenceRng([2, 0]));
    expect(run()).toEqual(run());
  });
});

describe('perspective helpers', () => {
  it('forSeat maps a pair to me/opp', () => {
    expect(forSeat({ p1: 1, p2: 2 }, 'p1')).toEqual({ me: 1, opp: 2 });
    expect(forSeat({ p1: 1, p2: 2 }, 'p2')).toEqual({ me: 2, opp: 1 });
  });

  it('sideFor maps a seat to me/opp/null', () => {
    expect(sideFor('p1', 'p1')).toBe('me');
    expect(sideFor('p1', 'p2')).toBe('opp');
    expect(sideFor(null, 'p1')).toBeNull();
  });
});
