import { LOBBY_MAX_PLAYERS, type PublicPlayer } from '@rps/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db, DbHandle } from '../db/client';
import { lobbies as lobbiesTable } from '../db/schema';
import { createTestDb } from '../test/db';
import { createMatch, createUser } from '../test/factories';
import { RecordingOutbox, waitFor } from '../test/outbox';
import { ChallengeService } from './challenge';
import { LobbyService } from './lobby';
import { MatchService } from './match';
import { MatchmakingService } from './matchmaking';
import { WalletService } from './wallet';

let handle: DbHandle;
let db: Db;
let wallet: WalletService;
let outbox: RecordingOutbox;
let matches: MatchService;
let matchmaking: MatchmakingService;
let lobbies: LobbyService;
let challenges: ChallengeService;

function wire(options: { emptyCloseMs?: number; ttlMs?: number } = {}) {
  outbox = new RecordingOutbox();
  matches = new MatchService(db, wallet, outbox, {
    config: { introMs: 0, roundMs: 5_000, graceMs: 0, revealMs: 0 },
  });
  let ch: ChallengeService | null = null;
  matchmaking = new MatchmakingService(matches, wallet, outbox, {
    throttleMs: 5,
    isBusy: (u) => ch?.hasPending(u) ?? false,
  });
  lobbies = new LobbyService(db, matches, outbox, {
    emptyCloseMs: options.emptyCloseMs ?? 60_000,
    directoryThrottleMs: 5,
  });
  ch = challenges = new ChallengeService(matches, matchmaking, lobbies, wallet, outbox, {
    ttlMs: options.ttlMs ?? 30_000,
  });
}

beforeAll(async () => {
  handle = await createTestDb();
  db = handle.db;
  wallet = new WalletService(db);
});
beforeEach(() => wire());
afterEach(() => {
  matches.shutdown();
  matchmaking.shutdown();
  lobbies.shutdown();
  challenges.shutdown();
  vi.restoreAllMocks();
});
afterAll(() => handle.close());

async function player(): Promise<PublicPlayer> {
  const u = await createUser(db, wallet);
  return { id: u.id, username: u.username, avatar: u.avatar };
}

const lastState = (userId: string) => outbox.last(userId, 'lobby:state')?.d;

describe('lobbies', () => {
  it('creates a lobby; the host gets the same lobby back if they create again', async () => {
    const host = await player();
    const slug = await lobbies.create(host, 4);
    expect(slug).toMatch(/^[a-z0-9]{8}$/);
    expect(await lobbies.create(host)).toBe(slug);
    expect(lobbies.summary(slug)).toMatchObject({
      host: { id: host.id },
      count: 0,
      max: 8,
      defaultHearts: 4,
    });
    expect(lobbies.directory().find((l) => l.slug === slug)).toBeUndefined(); // empty → not listed
  });

  it('joining broadcasts the full player list to every member', async () => {
    const [host, guest] = [await player(), await player()];
    const slug = await lobbies.create(host);
    lobbies.join(host, slug);
    lobbies.join(guest, slug);

    const expected = {
      slug,
      hostId: host.id,
      maxPlayers: LOBBY_MAX_PLAYERS,
      players: [
        { ...host, inMatch: false },
        { ...guest, inMatch: false },
      ],
    };
    expect(lastState(host.id)).toMatchObject(expected);
    expect(lastState(guest.id)).toMatchObject(expected);
    expect(lobbies.lobbyOf(guest.id)).toBe(slug);
  });

  it('pushes directory updates to players browsing the lobby list', async () => {
    const [host, browser] = [await player(), await player()];
    const slug = await lobbies.create(host);
    lobbies.subscribeDirectory(browser.id);
    expect(
      outbox.last(browser.id, 'lobbies:directory')?.d.lobbies.some((l) => l.slug === slug),
    ).toBe(false);
    lobbies.join(host, slug);
    await waitFor(() =>
      outbox
        .last(browser.id, 'lobbies:directory')!
        .d.lobbies.some((l) => l.slug === slug && l.count === 1),
    );
  });

  it(`refuses a ${LOBBY_MAX_PLAYERS + 1}th player`, async () => {
    const host = await player();
    const slug = await lobbies.create(host);
    lobbies.join(host, slug);
    for (let i = 1; i < LOBBY_MAX_PLAYERS; i++) lobbies.join(await player(), slug);
    const late = await player();
    expect(() => lobbies.join(late, slug)).toThrow(expect.objectContaining({ code: 'LOBBY_FULL' }));
  });

  it('rejoining is harmless; joining another lobby leaves the first', async () => {
    const [h1, h2, p] = [await player(), await player(), await player()];
    const [s1, s2] = [await lobbies.create(h1), await lobbies.create(h2)];
    lobbies.join(h1, s1);
    lobbies.join(p, s1);
    lobbies.join(p, s1);
    expect(lastState(h1.id)!.players).toHaveLength(2);

    lobbies.join(p, s2);
    expect(outbox.last(p.id, 'lobby:left')?.d).toEqual({ slug: s1, reason: 'left' });
    expect(lastState(h1.id)!.players.map((x) => x.id)).toEqual([h1.id]);
    expect(lobbies.lobbyOf(p.id)).toBe(s2);
  });

  it('passes host to the longest-present member when the host leaves', async () => {
    const [host, first, second] = [await player(), await player(), await player()];
    const slug = await lobbies.create(host);
    for (const p of [host, first, second]) lobbies.join(p, slug);
    lobbies.leave(host.id);
    expect(lastState(first.id)!.hostId).toBe(first.id);
    expect(lobbies.summary(slug)?.host.id).toBe(first.id);
    // ...and it's persisted, so it survives a restart.
    await vi.waitFor(async () => {
      const [r] = await db.select().from(lobbiesTable).where(eq(lobbiesTable.slug, slug));
      expect(r!.hostId).toBe(first.id);
    });
  });

  it('closes an empty lobby after the grace period', async () => {
    wire({ emptyCloseMs: 30 });
    const host = await player();
    const slug = await lobbies.create(host);
    lobbies.join(host, slug);
    lobbies.leave(host.id);
    expect(lobbies.summary(slug)).not.toBeNull(); // still open during the grace period
    await waitFor(() => lobbies.summary(slug) === null);
    await vi.waitFor(async () => {
      const [r] = await db.select().from(lobbiesTable).where(eq(lobbiesTable.slug, slug));
      expect(r!.status).toBe('closed');
    });
    expect(() => lobbies.join(host, slug)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('a refresh within the grace period keeps the lobby', async () => {
    wire({ emptyCloseMs: 50 });
    const host = await player();
    const slug = await lobbies.create(host);
    lobbies.join(host, slug);
    lobbies.disconnect(host.id);
    lobbies.join(host, slug); // came back
    await new Promise((r) => setTimeout(r, 80));
    expect(lobbies.summary(slug)?.count).toBe(1);
  });

  it('open lobbies survive a server restart', async () => {
    const host = await player();
    const slug = await lobbies.create(host, 5);
    lobbies.shutdown();

    wire(); // "restart"
    expect(lobbies.summary(slug)).toBeNull();
    expect(await lobbies.loadOnBoot()).toBeGreaterThanOrEqual(1);
    expect(lobbies.summary(slug)).toMatchObject({ host: { id: host.id }, defaultHearts: 5 });
    lobbies.join(host, slug);
  });

  it('shows who is in a match', async () => {
    const [a, b] = [await player(), await player()];
    const slug = await lobbies.create(a);
    lobbies.join(a, slug);
    lobbies.join(b, slug);
    await matches.create({ source: 'queue', wagerCents: 500, userIds: [a.id, b.id] });
    await waitFor(() => lastState(b.id)!.players.every((p) => p.inMatch));
  });
});

describe('challenges', () => {
  async function lobbyWith(n: number, defaultHearts = 3) {
    const players = await Promise.all(Array.from({ length: n }, player));
    const slug = await lobbies.create(players[0]!, defaultHearts);
    for (const p of players) lobbies.join(p, slug);
    return { slug, players };
  }

  it('delivers the challenge to both sides', async () => {
    const { players } = await lobbyWith(2, 4);
    const [a, b] = players as [PublicPlayer, PublicPlayer];
    await challenges.send(a, { toUserId: b.id, wagerCents: 1_000 });

    const sent = outbox.last(a.id, 'challenge:sent')!.d;
    const received = outbox.last(b.id, 'challenge:received')!.d;
    expect(sent).toMatchObject({ to: { id: b.id }, wagerCents: 1_000, hearts: 4 }); // lobby default
    expect(received).toMatchObject({ challengeId: sent.challengeId, from: { id: a.id } });
    expect(challenges.hasPending(a.id) && challenges.hasPending(b.id)).toBe(true);
  });

  it('accept → match with the chosen wager and hearts, both stakes escrowed', async () => {
    const { players, slug } = await lobbyWith(2);
    const [a, b] = players as [PublicPlayer, PublicPlayer];
    await challenges.send(a, { toUserId: b.id, wagerCents: 2_500, hearts: 5 });
    const { challengeId } = outbox.last(b.id, 'challenge:received')!.d;

    await challenges.respond(b.id, { challengeId, accept: true });

    expect(outbox.last(a.id, 'challenge:resolved')?.d.outcome).toBe('accepted');
    expect(outbox.last(b.id, 'match:found')?.d).toMatchObject({
      wagerCents: 2_500,
      hearts: 5,
      seat: 2,
    });
    expect(await wallet.getBalance(a.id)).toBe(2_500);
    expect(await wallet.getBalance(b.id)).toBe(2_500);
    expect(challenges.hasPending(a.id)).toBe(false);
    expect(lobbies.lobbyOf(a.id)).toBe(slug); // still in the lobby during the match
  });

  it('decline, cancel and expiry all tell both players', async () => {
    wire({ ttlMs: 40 });
    const { players } = await lobbyWith(3);
    const [a, b, c] = players as [PublicPlayer, PublicPlayer, PublicPlayer];

    await challenges.send(a, { toUserId: b.id, wagerCents: 100 });
    let id = outbox.last(b.id, 'challenge:received')!.d.challengeId;
    await challenges.respond(b.id, { challengeId: id, accept: false });
    expect(outbox.last(a.id, 'challenge:resolved')?.d).toEqual({
      challengeId: id,
      outcome: 'declined',
    });

    await challenges.send(a, { toUserId: c.id, wagerCents: 100 });
    id = outbox.last(c.id, 'challenge:received')!.d.challengeId;
    expect(() => challenges.cancel(c.id, id)).toThrow(); // only the sender can cancel
    challenges.cancel(a.id, id);
    expect(outbox.last(c.id, 'challenge:resolved')?.d.outcome).toBe('cancelled');

    await challenges.send(b, { toUserId: c.id, wagerCents: 100 });
    await waitFor(() => outbox.last(b.id, 'challenge:resolved')?.d.outcome === 'expired');
    expect(challenges.hasPending(b.id) || challenges.hasPending(c.id)).toBe(false);
    await expect(challenges.respond(c.id, { challengeId: id, accept: true })).rejects.toMatchObject(
      {
        code: 'CHALLENGE_EXPIRED',
      },
    );
  });

  it('only players in the same lobby can be challenged', async () => {
    const { players } = await lobbyWith(1);
    const stranger = await player();
    await expect(
      challenges.send(players[0]!, { toUserId: stranger.id, wagerCents: 100 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      challenges.send(players[0]!, { toUserId: players[0]!.id, wagerCents: 100 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('one commitment at a time: pending challenge, queue and match exclude each other', async () => {
    const { players } = await lobbyWith(4);
    const [a, b, c, d] = players as [PublicPlayer, PublicPlayer, PublicPlayer, PublicPlayer];
    await challenges.send(a, { toUserId: b.id, wagerCents: 100 });

    // a already has one outgoing; b is already being challenged.
    await expect(challenges.send(a, { toUserId: c.id, wagerCents: 100 })).rejects.toMatchObject({
      code: 'ALREADY_COMMITTED',
    });
    await expect(challenges.send(c, { toUserId: b.id, wagerCents: 100 })).rejects.toMatchObject({
      code: 'ALREADY_COMMITTED',
    });
    // Neither can queue while the challenge is pending.
    await expect(matchmaking.join(a.id, 500)).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    await expect(matchmaking.join(b.id, 500)).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    // A queued player can't send or receive challenges.
    await matchmaking.join(d.id, 1_500);
    await expect(challenges.send(c, { toUserId: d.id, wagerCents: 100 })).rejects.toMatchObject({
      code: 'ALREADY_COMMITTED',
    });
    await expect(challenges.send(d, { toUserId: c.id, wagerCents: 100 })).rejects.toMatchObject({
      code: 'ALREADY_COMMITTED',
    });
  });

  it('leaving the lobby (or disconnecting) cancels a pending challenge', async () => {
    const { players } = await lobbyWith(2);
    const [a, b] = players as [PublicPlayer, PublicPlayer];
    await challenges.send(a, { toUserId: b.id, wagerCents: 100 });
    lobbies.disconnect(b.id);
    expect(outbox.last(a.id, 'challenge:resolved')?.d.outcome).toBe('cancelled');
    expect(challenges.hasPending(a.id)).toBe(false);
  });

  it("the target can't accept a wager they can't afford — and can still decline", async () => {
    const { players } = await lobbyWith(2);
    const [a, b] = players as [PublicPlayer, PublicPlayer];
    const drain = await createMatch(db, 4_000);
    await wallet.holdWagers(drain.id, [{ userId: b.id, cents: 4_000 }]); // b has $10
    await challenges.send(a, { toUserId: b.id, wagerCents: 2_000 });
    const { challengeId } = outbox.last(b.id, 'challenge:received')!.d;

    await expect(challenges.respond(b.id, { challengeId, accept: true })).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });
    expect(challenges.hasPending(b.id)).toBe(true);
    await challenges.respond(b.id, { challengeId, accept: false });
    expect(await wallet.getBalance(a.id)).toBe(5_000);
  });

  it('if the challenger went broke before the accept, nobody is charged', async () => {
    const { players } = await lobbyWith(2);
    const [a, b] = players as [PublicPlayer, PublicPlayer];
    await challenges.send(a, { toUserId: b.id, wagerCents: 3_000 });
    const { challengeId } = outbox.last(b.id, 'challenge:received')!.d;
    const drain = await createMatch(db, 4_000);
    await wallet.holdWagers(drain.id, [{ userId: a.id, cents: 4_000 }]); // a now has $10

    await challenges.respond(b.id, { challengeId, accept: true });
    expect(outbox.last(b.id, 'challenge:resolved')?.d.outcome).toBe('insufficient_funds');
    expect(await wallet.getBalance(b.id)).toBe(5_000);
    expect(matches.isInMatch(a.id) || matches.isInMatch(b.id)).toBe(false);
  });

  it("the challenger can't offer more than they have", async () => {
    const { players } = await lobbyWith(2);
    const drain = await createMatch(db, 4_500);
    await wallet.holdWagers(drain.id, [{ userId: players[0]!.id, cents: 4_500 }]);
    await expect(
      challenges.send(players[0]!, { toUserId: players[1]!.id, wagerCents: 1_000 }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });
});
