import type { MeResponse, ServerMessage } from '@jnp/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from './api';
import { initialChallengeState, reduceChallenges } from './challenges';
import { initialLobbyState, reduceLobby, selectLobbyPlayers } from './lobby';
import { createRealtime } from './realtime';
import { createSession } from './session';
import { FakeSocket, opponent, UUID_A, UUID_B } from './test-utils';

const me: MeResponse = {
  user: { id: UUID_A, username: 'alice', avatar: 'circle' },
  balanceCents: 5_000,
};
const CH_ID = '99999999-2222-4333-8444-555555555555';

const lobbyState = (slug: string): ServerMessage => ({
  t: 'lobby:state',
  d: {
    slug,
    hostId: UUID_A,
    defaultHearts: 3,
    maxPlayers: 8,
    players: [
      { ...me.user, inMatch: false },
      { ...opponent, inMatch: true },
    ],
  },
});
const snapshot = (lobbySlug: string | null = null): ServerMessage => ({
  t: 'session:state',
  d: { user: me.user, balanceCents: 5_000, queuePool: null, lobbySlug, activeMatch: null },
});

describe('lobby reducer', () => {
  const wanting = { ...initialLobbyState, desiredSlug: 'abcd2345', status: 'joining' as const };

  it('joins when the state for the lobby we want arrives', () => {
    const s = reduceLobby(wanting, lobbyState('abcd2345'));
    expect(s).toMatchObject({ status: 'joined', current: { slug: 'abcd2345' } });
  });

  it('ignores state for a lobby we navigated away from', () => {
    expect(reduceLobby(wanting, lobbyState('zzzz9999'))).toBe(wanting);
  });

  it('not found / full → gone, with the error', () => {
    const s = reduceLobby(wanting, {
      t: 'error',
      rid: 'lobby',
      d: { code: 'LOBBY_FULL', message: 'This lobby is full (8 players).' },
    });
    expect(s).toMatchObject({ status: 'gone', error: { code: 'LOBBY_FULL' } });
  });

  it('directory updates replace the list', () => {
    const lobbies = [{ slug: 'abcd2345', host: opponent, count: 2, max: 8, defaultHearts: 3 }];
    expect(
      reduceLobby(initialLobbyState, { t: 'lobbies:directory', d: { lobbies } }).directory,
    ).toEqual(lobbies);
  });

  it('marks me and the host in the player list', () => {
    const s = reduceLobby(wanting, lobbyState('abcd2345'));
    expect(selectLobbyPlayers(s.current!, UUID_A)).toEqual([
      expect.objectContaining({ id: UUID_A, isMe: true, isHost: true, inMatch: false }),
      expect.objectContaining({ id: UUID_B, isMe: false, isHost: false, inMatch: true }),
    ]);
  });
});

describe('challenge reducer', () => {
  const sent: ServerMessage = {
    t: 'challenge:sent',
    d: { challengeId: CH_ID, to: opponent, wagerCents: 1_000, hearts: 4, expiresAt: 30_000 },
  };

  it('tracks an outgoing challenge, then a decline notice', () => {
    let s = reduceChallenges(initialChallengeState, sent);
    expect(s.pending).toMatchObject({
      direction: 'out',
      other: opponent,
      wagerCents: 1_000,
      hearts: 4,
    });
    s = reduceChallenges(s, {
      t: 'challenge:resolved',
      d: { challengeId: CH_ID, outcome: 'declined' },
    });
    expect(s).toMatchObject({ pending: null, notice: { outcome: 'declined', direction: 'out' } });
  });

  it('tracks an incoming challenge; accepted leaves no notice (the match starts)', () => {
    let s = reduceChallenges(initialChallengeState, {
      t: 'challenge:received',
      d: { challengeId: CH_ID, from: opponent, wagerCents: 500, hearts: 3, expiresAt: 1 },
    });
    expect(s.pending?.direction).toBe('in');
    s = reduceChallenges(s, {
      t: 'challenge:resolved',
      d: { challengeId: CH_ID, outcome: 'accepted' },
    });
    expect(s).toMatchObject({ pending: null, notice: null });
  });

  it('a refused request shows its error', () => {
    const s = reduceChallenges(
      { ...initialChallengeState, busy: true },
      {
        t: 'error',
        rid: 'challenge',
        d: { code: 'ALREADY_COMMITTED', message: 'That player is busy right now.' },
      },
    );
    expect(s).toMatchObject({ busy: false, error: { message: 'That player is busy right now.' } });
  });

  it('a reconnect clears a stale pending challenge', () => {
    const s = reduceChallenges(reduceChallenges(initialChallengeState, sent), snapshot());
    expect(s.pending).toBeNull();
  });
});

describe('lobby + challenges over the connection', () => {
  beforeEach(() => FakeSocket.reset());

  function fakeApi(): Api {
    return {
      health: vi.fn(),
      signup: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
      me: vi.fn(async () => me),
      updateProfile: vi.fn(),
      createLobby: vi.fn(),
      getLobby: vi.fn(),
    };
  }

  it('entering before the socket is open joins on connect, and re-joins after a reconnect', async () => {
    vi.useFakeTimers();
    const session = createSession(fakeApi());
    await session.intents.load();
    const rt = createRealtime(session, {
      url: 'ws://t/ws',
      createSocket: (u) => new FakeSocket(u),
      random: () => 0,
    });

    rt.lobby.intents.enter('abcd2345'); // socket not open yet → nothing sent
    const s1 = FakeSocket.latest();
    s1.open();
    s1.receive(snapshot());
    expect(s1.sent).toContainEqual({ t: 'lobby:join', rid: 'lobby', d: { slug: 'abcd2345' } });
    s1.receive(lobbyState('abcd2345'));
    expect(rt.lobby.store.get().status).toBe('joined');

    // Connection drops → reconnect → server forgot us → we re-join automatically.
    s1.serverClose(1006);
    vi.advanceTimersByTime(1_000);
    const s2 = FakeSocket.latest();
    expect(s2).not.toBe(s1);
    s2.open();
    s2.receive(snapshot(null));
    expect(s2.sent).toContainEqual({ t: 'lobby:join', rid: 'lobby', d: { slug: 'abcd2345' } });

    rt.lobby.intents.exit();
    expect(s2.sent.at(-1)).toEqual({ t: 'lobby:leave', d: {} });
    expect(rt.lobby.store.get()).toMatchObject({ desiredSlug: null, current: null });
    rt.dispose();
    vi.useRealTimers();
  });

  it('challenge intents send the right messages', async () => {
    const session = createSession(fakeApi());
    await session.intents.load();
    const rt = createRealtime(session, {
      url: 'ws://t/ws',
      createSocket: (u) => new FakeSocket(u),
    });
    const s = FakeSocket.latest();
    s.open();

    rt.challenges.intents.send(UUID_B, 1_500, 5);
    expect(s.sent.at(-1)).toEqual({
      t: 'challenge:send',
      rid: 'challenge',
      d: { toUserId: UUID_B, wagerCents: 1_500, hearts: 5 },
    });
    expect(rt.challenges.store.get().busy).toBe(true);

    s.receive({
      t: 'challenge:sent',
      d: { challengeId: CH_ID, to: opponent, wagerCents: 1_500, hearts: 5, expiresAt: 1 },
    });
    rt.challenges.intents.cancel();
    expect(s.sent.at(-1)).toEqual({
      t: 'challenge:cancel',
      rid: 'challenge',
      d: { challengeId: CH_ID },
    });
    rt.challenges.intents.accept(); // not an incoming challenge → ignored
    expect(s.sent.at(-1)?.t).toBe('challenge:cancel');

    s.receive({ t: 'challenge:resolved', d: { challengeId: CH_ID, outcome: 'cancelled' } });
    s.receive({
      t: 'challenge:received',
      d: { challengeId: CH_ID, from: opponent, wagerCents: 100, hearts: 3, expiresAt: 1 },
    });
    rt.challenges.intents.accept();
    expect(s.sent.at(-1)).toEqual({
      t: 'challenge:respond',
      rid: 'challenge',
      d: { challengeId: CH_ID, accept: true },
    });
    rt.dispose();
  });
});
