import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db, DbHandle } from '../db/client';
import { createTestDb } from '../test/db';
import { createMatch, createUser } from '../test/factories';
import { RecordingOutbox, waitFor } from '../test/outbox';
import { MatchService } from './match';
import { MatchmakingService } from './matchmaking';
import { WalletService } from './wallet';

let handle: DbHandle;
let db: Db;
let wallet: WalletService;
let outbox: RecordingOutbox;
let matches: MatchService;
let mm: MatchmakingService;

beforeAll(async () => {
  handle = await createTestDb();
  db = handle.db;
  wallet = new WalletService(db);
});
beforeEach(() => {
  outbox = new RecordingOutbox();
  matches = new MatchService(db, wallet, outbox, {
    config: { introMs: 0, roundMs: 5_000, graceMs: 0, revealMs: 0 },
  });
  mm = new MatchmakingService(matches, wallet, outbox, { throttleMs: 10 });
});
afterEach(() => {
  matches.shutdown();
  mm.shutdown();
  vi.restoreAllMocks();
});
afterAll(() => handle.close());

const user = () => createUser(db, wallet);
const lastCounts = () =>
  outbox.sent.filter((s) => s.message.t === 'queue:counts').at(-1)?.message.d as
    { counts: Record<string, number> } | undefined;

describe('joining and leaving', () => {
  it('joins a pool and broadcasts the live count', async () => {
    const a = await user();
    await mm.join(a.id, 500);
    expect(mm.poolOf(a.id)).toBe(500);
    expect(outbox.last(a.id, 'queue:joined')?.d).toEqual({ pool: 500 });
    await waitFor(() => lastCounts()?.counts['500'] === 1);
    expect(lastCounts()?.counts).toEqual({ '500': 1, '1000': 0, '1500': 0 });
  });

  it('leaving removes the player and updates the count', async () => {
    const a = await user();
    await mm.join(a.id, 1_000);
    mm.leave(a.id);
    expect(mm.poolOf(a.id)).toBeNull();
    expect(outbox.last(a.id, 'queue:left')?.d).toEqual({ pool: 1_000 });
    await waitFor(() => lastCounts()?.counts['1000'] === 0 || lastCounts() === undefined);
    expect(mm.counts()['1000']).toBe(0);
  });

  it('joining another pool moves the player', async () => {
    const a = await user();
    await mm.join(a.id, 500);
    await mm.join(a.id, 1_500);
    expect(mm.poolOf(a.id)).toBe(1_500);
    expect(mm.counts()).toEqual({ '500': 0, '1000': 0, '1500': 1 });
    expect(outbox.last(a.id, 'queue:left')?.d).toEqual({ pool: 500 });
  });

  it('joining the same pool twice is harmless', async () => {
    const a = await user();
    await mm.join(a.id, 500);
    await mm.join(a.id, 500);
    expect(mm.counts()['500']).toBe(1);
  });

  it('refuses a player who cannot afford the pool', async () => {
    const a = await user();
    const drain = await createMatch(db, 4_000);
    await wallet.holdWagers(drain.id, [{ userId: a.id, cents: 4_000 }]); // $10 left
    await expect(mm.join(a.id, 1_500)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    await expect(mm.join(a.id, 1_000)).resolves.toBeUndefined();
  });

  it('disconnect drops the player silently', async () => {
    const a = await user();
    await mm.join(a.id, 500);
    outbox.clear();
    mm.disconnect(a.id);
    expect(mm.poolOf(a.id)).toBeNull();
    expect(outbox.to(a.id).filter((m) => m.t === 'queue:left')).toHaveLength(0);
  });

  it('throttles count broadcasts', async () => {
    const players = await Promise.all(Array.from({ length: 5 }, user));
    outbox.clear();
    for (const p of players) await mm.join(p.id, 1_000);
    await waitFor(() => lastCounts() !== undefined);
    await new Promise((r) => setTimeout(r, 30));
    const broadcasts = outbox.sent.filter((s) => s.message.t === 'queue:counts');
    expect(broadcasts.length).toBeLessThan(5);
  });
});

describe('pairing', () => {
  it('pairs two players in the same pool into a match', async () => {
    const [a, b] = [await user(), await user()];
    await mm.join(a.id, 500);
    await mm.join(b.id, 500);
    await waitFor(() => matches.isInMatch(a.id) && outbox.ofType(b.id, 'match:found').length === 1);

    expect(outbox.last(a.id, 'match:found')?.d).toMatchObject({
      opponent: { id: b.id },
      wagerCents: 500,
    });
    expect(mm.poolOf(a.id)).toBeNull();
    expect(mm.counts()['500']).toBe(0);
    expect(await wallet.getBalance(a.id)).toBe(4_500);
  });

  it('never pairs players from different pools', async () => {
    const [a, b] = [await user(), await user()];
    await mm.join(a.id, 500);
    await mm.join(b.id, 1_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(matches.isInMatch(a.id) || matches.isInMatch(b.id)).toBe(false);
  });

  it('pairs in arrival order (FIFO)', async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    await mm.join(a.id, 1_500);
    await mm.join(b.id, 1_500);
    await mm.join(c.id, 1_500);
    await waitFor(() => outbox.ofType(a.id, 'match:found').length === 1);
    expect(outbox.last(a.id, 'match:found')?.d.opponent.id).toBe(b.id);
    expect(mm.poolOf(c.id)).toBe(1_500);
  });

  it('refuses to queue a player who is in a match', async () => {
    const [a, b] = [await user(), await user()];
    await mm.join(a.id, 500);
    await mm.join(b.id, 500);
    await waitFor(() => matches.isInMatch(a.id));
    await expect(mm.join(a.id, 1_000)).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
  });

  it('if a player went broke after queuing, the opponent goes back to the front of the queue', async () => {
    const [a, b] = [await user(), await user()];
    const drain = await createMatch(db, 5_000);
    await wallet.holdWagers(drain.id, [{ userId: b.id, cents: 5_000 }]); // b has $0
    await mm.join(a.id, 1_500);

    // Simulate the race: b's balance check passes (stale read), but the money is gone
    // by the time the escrow hold runs at pairing.
    vi.spyOn(wallet, 'getBalance').mockResolvedValueOnce(5_000);
    await mm.join(b.id, 1_500);
    await waitFor(() => outbox.ofType(b.id, 'error').length === 1);

    expect(outbox.last(b.id, 'error')?.d.code).toBe('INSUFFICIENT_FUNDS');
    expect(outbox.last(b.id, 'queue:left')?.d).toEqual({ pool: 1_500 });
    expect(mm.poolOf(a.id)).toBe(1_500); // a is still queued...
    expect(await wallet.getBalance(a.id)).toBe(5_000); // ...and was never charged
    expect(matches.isInMatch(a.id)).toBe(false);
  });
});

describe('burst pairing', () => {
  it('20 players joining at once → 10 matches, nobody paired twice, everyone charged once', async () => {
    const players = await Promise.all(Array.from({ length: 20 }, user));
    await Promise.all(players.map((p) => mm.join(p.id, 500)));
    await waitFor(
      () => players.every((p) => outbox.ofType(p.id, 'match:found').length === 1),
      10_000,
    );

    const opponents = new Map(
      players.map((p) => [p.id, outbox.last(p.id, 'match:found')!.d.opponent.id]),
    );
    for (const [me, opp] of opponents) expect(opponents.get(opp)).toBe(me); // pairs are mutual
    expect(new Set(players.map((p) => outbox.last(p.id, 'match:found')!.d.matchId)).size).toBe(10);
    for (const p of players) expect(await wallet.getBalance(p.id)).toBe(4_500);
    expect(mm.counts()['500']).toBe(0);
  });
});
