import type { MeResponse, ServerMessage } from '@jnp/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from './api';
import { createClockSync } from './clock';
import { createConnection } from './connection';
import { reduceMatch, type ClientMatch, type MatchStoreState } from './match';
import { createRealtime } from './realtime';
import { createSession } from './session';
import { FakeSocket, MATCH_ID, opponent, UUID_A } from './test-utils';
import { selectMatchView } from './view';

const me: MeResponse = {
  user: { id: UUID_A, username: 'alice', avatar: 'circle' },
  balanceCents: 5_000,
};

beforeEach(() => {
  FakeSocket.reset();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const connect = (extra: Partial<Parameters<typeof createConnection>[0]> = {}) =>
  createConnection({ url: 'ws://test/ws', createSocket: (u) => new FakeSocket(u), ...extra });

// ── Clock sync ───────────────────────────────────────────────────────────

describe('clock sync', () => {
  it('estimates the server offset from the lowest-latency sample', () => {
    const clock = createClockSync();
    expect(clock.offset).toBe(0);
    clock.sample(1_000, 6_100, 1_200); // rtt 200 → offset 6100 − 1100 = 5000
    clock.sample(2_000, 7_020, 2_040); // rtt 40  → offset 7020 − 2020 = 5000
    clock.sample(3_000, 9_000, 3_500); // rtt 500, noisy → ignored
    expect(clock.rtt).toBe(40);
    expect(clock.offset).toBe(5_000);
  });

  it('ignores impossible samples', () => {
    const clock = createClockSync();
    clock.sample(2_000, 5_000, 1_000);
    expect(clock.rtt).toBeNull();
  });
});

// ── Connection ───────────────────────────────────────────────────────────

describe('connection', () => {
  it('connects, pings for clock sync and exposes server time', () => {
    let t = 10_000;
    const c = connect({ now: () => t });
    c.connect();
    expect(c.store.get().status).toBe('connecting');
    const s = FakeSocket.latest();
    s.open();
    expect(c.store.get().status).toBe('open');
    expect(s.sent[0]).toEqual({ t: 'ping', d: { clientTs: 10_000 } });

    t = 10_100;
    s.receive({ t: 'pong', d: { clientTs: 10_000, serverTs: 60_050 } });
    expect(c.serverNow()).toBe(10_100 + 50_000);
  });

  it('delivers parsed messages and drops invalid ones', () => {
    const c = connect();
    const got: ServerMessage[] = [];
    c.onMessage((m) => got.push(m));
    c.connect();
    const s = FakeSocket.latest();
    s.open();
    s.onmessage?.({ data: '{"t":"nonsense"}' });
    s.receive({ t: 'wallet:balance', d: { balanceCents: 42 } });
    expect(got).toEqual([{ t: 'wallet:balance', d: { balanceCents: 42 } }]);
  });

  it('send() returns false while not open', () => {
    const c = connect();
    expect(c.send({ t: 'queue:leave', d: {} })).toBe(false);
    c.connect();
    expect(c.send({ t: 'queue:leave', d: {} })).toBe(false);
    FakeSocket.latest().open();
    expect(c.send({ t: 'queue:leave', d: {} })).toBe(true);
  });

  it('reconnects with backoff after an unexpected close', () => {
    const c = connect({ random: () => 1, minBackoffMs: 500 });
    c.connect();
    FakeSocket.latest().open();
    FakeSocket.latest().serverClose(1006);
    expect(c.store.get().status).toBe('reconnecting');
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(499);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);
    // second failure waits longer
    FakeSocket.latest().serverClose(1006);
    vi.advanceTimersByTime(999);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);
  });

  it.each([
    [4001, 'Replaced by a newer connection'],
    [4002, 'Logged out'],
  ])('does not reconnect after close code %i', (code, reason) => {
    const c = connect();
    c.connect();
    FakeSocket.latest().open();
    FakeSocket.latest().serverClose(code, reason);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(c.store.get()).toEqual({ status: 'closed', closedReason: reason });
  });

  it('disconnect() closes cleanly and does not reconnect', () => {
    const c = connect();
    c.connect();
    const s = FakeSocket.latest();
    s.open();
    c.disconnect();
    expect(s.closedWith?.code).toBe(1000);
    expect(c.store.get().status).toBe('idle');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

// ── Match reducer + view ─────────────────────────────────────────────────

const empty: MatchStoreState = { current: null, error: null };
const fold = (msgs: ServerMessage[], start = empty) => msgs.reduce(reduceMatch, start);

const found: ServerMessage = {
  t: 'match:found',
  d: { matchId: MATCH_ID, opponent, wagerCents: 500, potCents: 1_000, hearts: 3, seat: 1 },
};
const roundStart = (round: number, opensAt: number, hearts = { me: 3, opp: 3 }): ServerMessage => ({
  t: 'match:round_start',
  d: {
    matchId: MATCH_ID,
    round,
    opensAtServerTs: opensAt,
    deadlineServerTs: opensAt + 10_000,
    hearts,
  },
});

describe('match reducer and view', () => {
  it('match found → intro until round 1 opens', () => {
    const s = fold([found, roundStart(1, 5_000)]);
    const view = selectMatchView(s.current!, 4_000);
    expect(view).toMatchObject({ phase: 'intro', canPick: false, hearts: { me: 3, opp: 3 } });
  });

  it('picking with a countdown once the round opens', () => {
    const s = fold([found, roundStart(1, 5_000)]);
    expect(selectMatchView(s.current!, 5_000)).toMatchObject({
      phase: 'picking',
      canPick: true,
      secondsLeft: 10,
      timeFraction: 1,
    });
    expect(selectMatchView(s.current!, 13_500)).toMatchObject({
      secondsLeft: 2,
      timeFraction: 0.15,
    });
  });

  it('after locking in: waiting, and opponent-locked shows without their card', () => {
    let s = fold([found, roundStart(1, 5_000)]);
    s = { ...s, current: { ...s.current!, myPick: 'rock' } };
    s = fold(
      [
        { t: 'match:pick_ack', d: { matchId: MATCH_ID, round: 1 } },
        { t: 'match:opponent_locked', d: { matchId: MATCH_ID, round: 1 } },
      ],
      s,
    );
    const view = selectMatchView(s.current!, 6_000);
    expect(view).toMatchObject({
      phase: 'waiting',
      canPick: false,
      myPick: 'rock',
      oppLocked: true,
    });
  });

  it('time up without a pick → waiting (server will auto-pick)', () => {
    const s = fold([found, roundStart(1, 5_000)]);
    expect(selectMatchView(s.current!, 15_100)).toMatchObject({
      phase: 'waiting',
      canPick: false,
      secondsLeft: 0,
    });
  });

  it('round result → revealing with cards and the random-card flag, then next round', () => {
    const s = fold([
      found,
      roundStart(1, 5_000),
      {
        t: 'match:round_result',
        d: {
          matchId: MATCH_ID,
          round: 1,
          cards: { me: 'rock', opp: 'paper' },
          autoPicked: { me: false, opp: true },
          loser: 'me',
          hearts: { me: 2, opp: 3 },
        },
      },
      roundStart(2, 20_000, { me: 2, opp: 3 }),
    ]);
    const revealing = selectMatchView(s.current!, 19_000);
    expect(revealing).toMatchObject({
      phase: 'revealing',
      round: 2,
      hearts: { me: 2, opp: 3 },
      reveal: { cards: { me: 'rock', opp: 'paper' }, autoPicked: { opp: true }, loser: 'me' },
    });
    expect(selectMatchView(s.current!, 20_000)).toMatchObject({
      phase: 'picking',
      reveal: null,
      myPick: null,
    });
  });

  it('match end → ended with the result', () => {
    const s = fold([
      found,
      roundStart(1, 5_000),
      {
        t: 'match:end',
        d: {
          matchId: MATCH_ID,
          winner: 'me',
          reason: 'hearts',
          payoutCents: 1_000,
          balanceCents: 5_500,
        },
      },
    ]);
    expect(selectMatchView(s.current!, 99_999)).toMatchObject({
      phase: 'ended',
      result: { winner: 'me', payoutCents: 1_000 },
    });
  });

  it('ignores messages for another match', () => {
    const s = fold([found]);
    const after = reduceMatch(s, {
      ...roundStart(1, 0),
      d: { ...(roundStart(1, 0).d as object), matchId: UUID_A },
    } as ServerMessage);
    expect(after).toBe(s);
  });

  it('a rejected pick undoes the optimistic card', () => {
    let s = fold([found, roundStart(1, 5_000)]);
    s = { ...s, current: { ...s.current!, myPick: 'rock' } as ClientMatch };
    s = reduceMatch(s, {
      t: 'error',
      rid: 'pick:1',
      d: { code: 'INVALID_STATE', message: 'Too late' },
    });
    expect(s.current!.myPick).toBeNull();
    expect(s.error?.message).toBe('Too late');
  });

  it('restores a live match from the reconnect snapshot', () => {
    const s = reduceMatch(empty, {
      t: 'session:state',
      d: {
        user: me.user,
        balanceCents: 4_500,
        queuePool: null,
        lobbySlug: null,
        activeMatch: {
          matchId: MATCH_ID,
          opponent,
          wagerCents: 500,
          potCents: 1_000,
          round: 2,
          heartsMax: 3,
          hearts: { me: 2, opp: 3 },
          opensAtServerTs: 1_000,
          deadlineServerTs: 11_000,
          myPickLocked: false,
          oppPickLocked: true,
        },
      },
    });
    expect(selectMatchView(s.current!, 2_000)).toMatchObject({
      phase: 'picking',
      round: 2,
      oppLocked: true,
      heartsMax: 3,
    });
  });
});

// ── Realtime wiring ──────────────────────────────────────────────────────

function fakeApi(): Api {
  return {
    health: vi.fn(),
    signup: vi.fn(async () => me),
    login: vi.fn(async () => me),
    logout: vi.fn(async () => {}),
    me: vi.fn(async () => me),
    updateProfile: vi.fn(),
    createLobby: vi.fn(),
    getLobby: vi.fn(),
  };
}

describe('realtime', () => {
  it('connects when the session is authenticated and disconnects on logout', async () => {
    const session = createSession(fakeApi());
    const rt = createRealtime(session, {
      url: 'ws://t/ws',
      createSocket: (u) => new FakeSocket(u),
    });
    expect(FakeSocket.instances).toHaveLength(0);
    await session.intents.load();
    expect(FakeSocket.instances).toHaveLength(1);
    await session.intents.logout();
    expect(rt.connection.store.get().status).toBe('idle');
    rt.dispose();
  });

  it('routes messages to the session, matchmaking and match stores, and emits cues', async () => {
    const session = createSession(fakeApi());
    await session.intents.load();
    const rt = createRealtime(session, {
      url: 'ws://t/ws',
      createSocket: (u) => new FakeSocket(u),
    });
    const s = FakeSocket.latest();
    s.open();
    const cues: string[] = [];
    rt.match.cues.onAny((event) => cues.push(event));

    s.receive({ t: 'queue:counts', d: { counts: { '500': 3, '1000': 1 } } });
    expect(rt.matchmaking.store.get().counts).toEqual({ 500: 3, 1000: 1, 1500: 0 });

    rt.matchmaking.intents.join(500);
    expect(s.sent.at(-1)).toEqual({ t: 'queue:join', rid: 'queue', d: { pool: 500 } });
    expect(rt.matchmaking.store.get().pending).toBe(true);
    s.receive({ t: 'queue:joined', d: { pool: 500 } });
    expect(rt.matchmaking.store.get()).toMatchObject({ pool: 500, pending: false });

    s.receive(found);
    s.receive({ t: 'wallet:balance', d: { balanceCents: 4_500 } });
    expect(rt.matchmaking.store.get().pool).toBeNull();
    expect(session.store.get().balanceCents).toBe(4_500);
    s.receive(roundStart(1, 0));

    expect(rt.match.intents.pickCard('scissors')).toBe(true);
    expect(s.sent.at(-1)).toEqual({
      t: 'match:pick',
      rid: 'pick:1',
      d: { matchId: MATCH_ID, round: 1, card: 'scissors' },
    });
    expect(rt.match.intents.pickCard('rock')).toBe(false); // already picked

    s.receive({
      t: 'match:round_result',
      d: {
        matchId: MATCH_ID,
        round: 1,
        cards: { me: 'scissors', opp: 'paper' },
        autoPicked: { me: false, opp: false },
        loser: 'opp',
        hearts: { me: 3, opp: 2 },
      },
    });
    s.receive({
      t: 'match:end',
      d: {
        matchId: MATCH_ID,
        winner: 'me',
        reason: 'hearts',
        payoutCents: 1_000,
        balanceCents: 5_500,
      },
    });

    expect(cues).toEqual([
      'matchFound',
      'roundStarted',
      'roundRevealed',
      'heartLost',
      'matchEnded',
    ]);
    rt.match.intents.dismiss();
    expect(rt.match.store.get().current).toBeNull();
    rt.dispose();
  });

  it('a queue error (e.g. not enough money) shows on the matchmaking store', async () => {
    const session = createSession(fakeApi());
    await session.intents.load();
    const rt = createRealtime(session, {
      url: 'ws://t/ws',
      createSocket: (u) => new FakeSocket(u),
    });
    FakeSocket.latest().open();
    rt.matchmaking.intents.join(1_500);
    FakeSocket.latest().receive({
      t: 'error',
      rid: 'queue',
      d: { code: 'INSUFFICIENT_FUNDS', message: 'Need $15' },
    });
    expect(rt.matchmaking.store.get()).toMatchObject({
      pending: false,
      error: { code: 'INSUFFICIENT_FUNDS' },
    });
    rt.dispose();
  });
});

describe('server restart mid-match', () => {
  const snapshotWithoutMatch = (balanceCents: number): ServerMessage => ({
    t: 'session:state',
    d: { user: me.user, balanceCents, queuePool: null, lobbySlug: null, activeMatch: null },
  });

  it('shows "interrupted" with the settled balance instead of silently dropping the match', () => {
    const live = fold([found, roundStart(1, 5_000)]);
    const after = reduceMatch(live, snapshotWithoutMatch(5_000));
    expect(after.current?.result).toEqual({
      winner: null,
      reason: 'void_crash',
      payoutCents: 0,
      balanceCents: 5_000,
    });
    expect(selectMatchView(after.current!, 6_000).phase).toBe('ended');
  });

  it('leaves a finished match (result already shown) untouched', () => {
    const ended = fold([
      found,
      {
        t: 'match:end',
        d: {
          matchId: MATCH_ID,
          winner: 'me',
          reason: 'hearts',
          payoutCents: 1_000,
          balanceCents: 5_500,
        },
      },
    ]);
    expect(reduceMatch(ended, snapshotWithoutMatch(5_500))).toBe(ended);
  });

  it('does nothing when there was no match', () => {
    expect(reduceMatch(empty, snapshotWithoutMatch(5_000))).toBe(empty);
  });
});
