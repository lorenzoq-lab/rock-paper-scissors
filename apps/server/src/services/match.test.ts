import { sequenceRng } from '@rps/game-core';
import type { Card } from '@rps/shared';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Db, DbHandle } from '../db/client';
import { matches, matchPlayers, matchRounds } from '../db/schema';
import { AppError } from '../http/errors';
import { createTestDb } from '../test/db';
import { createMatch, createUser } from '../test/factories';
import { RecordingOutbox, waitFor, waitForAsync } from '../test/outbox';
import { RecordingAlerts } from '../ops/alerts';
import { checkLedgerInvariants } from './ledger-invariants';
import { MatchService, type MatchServiceOptions } from './match';
import { accounts, InsufficientFundsError, WalletService } from './wallet';

const FAST = { introMs: 0, roundMs: 300, graceMs: 20, revealMs: 0 };

let handle: DbHandle;
let db: Db;
let wallet: WalletService;
let outbox: RecordingOutbox;
const services: MatchService[] = [];

function newService(options: MatchServiceOptions = {}) {
  const s = new MatchService(db, wallet, outbox, { config: FAST, ...options });
  services.push(s);
  return s;
}

beforeAll(async () => {
  handle = await createTestDb();
  db = handle.db;
  wallet = new WalletService(db);
});
afterEach(() => {
  services.forEach((s) => s.shutdown());
  services.length = 0;
});
afterAll(() => handle.close());

async function twoPlayers() {
  outbox = new RecordingOutbox();
  return [await createUser(db, wallet), await createUser(db, wallet)] as const;
}

/** Waits for round `n` to start for a user, returns its round_start. */
async function roundStart(userId: string, n: number) {
  await waitFor(() => outbox.ofType(userId, 'match:round_start').some((m) => m.d.round === n));
  return outbox.ofType(userId, 'match:round_start').find((m) => m.d.round === n)!;
}

async function playRound(
  service: MatchService,
  matchId: string,
  a: string,
  b: string,
  n: number,
  ca: Card,
  cb: Card,
) {
  await roundStart(a, n);
  service.pick(a, { matchId, round: n, card: ca });
  service.pick(b, { matchId, round: n, card: cb });
  await waitFor(() => outbox.ofType(a, 'match:round_result').some((m) => m.d.round === n));
}

describe('MatchService.create', () => {
  it('escrows both stakes and tells each player about the match', async () => {
    const [a, b] = await twoPlayers();
    const service = newService();
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });

    expect(await wallet.getBalance(a.id)).toBe(4_500);
    expect(await wallet.getBalance(b.id)).toBe(4_500);
    expect(await wallet.accountBalance(accounts.escrow(matchId))).toBe(1_000);

    expect(outbox.last(a.id, 'match:found')?.d).toMatchObject({
      matchId,
      opponent: { id: b.id, username: b.username },
      wagerCents: 500,
      potCents: 1_000,
      hearts: 3,
      seat: 1,
    });
    expect(outbox.last(b.id, 'match:found')?.d).toMatchObject({ opponent: { id: a.id }, seat: 2 });
    expect(outbox.last(a.id, 'wallet:balance')?.d.balanceCents).toBe(4_500);

    const start = await roundStart(a.id, 1);
    expect(start.d.deadlineServerTs - start.d.opensAtServerTs).toBe(FAST.roundMs);
    expect(service.isInMatch(a.id) && service.isInMatch(b.id)).toBe(true);
  });

  it('moves no money and commits nobody if one player cannot cover the stake', async () => {
    const [rich, poor] = await twoPlayers();
    // Drain `poor` with a bare wallet hold (no seat in a match).
    const drain = await createMatch(db, 5_000);
    await wallet.holdWagers(drain.id, [{ userId: poor.id, cents: 5_000 }]);

    const service = newService();
    const err = await service
      .create({ source: 'queue', wagerCents: 500, userIds: [rich.id, poor.id] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsufficientFundsError);
    expect((err as InsufficientFundsError).userId).toBe(poor.id);
    expect(await wallet.getBalance(rich.id)).toBe(5_000);
    expect(service.isInMatch(rich.id) || service.isInMatch(poor.id)).toBe(false);
    // No match row left behind either.
    expect(service.activeCount).toBe(0);
  });

  it('refuses a player who is already in a match', async () => {
    const [a, b] = await twoPlayers();
    const c = await createUser(db, wallet);
    const service = newService();
    await service.create({ source: 'queue', wagerCents: 500, userIds: [a.id, b.id] });
    await expect(
      service.create({ source: 'queue', wagerCents: 500, userIds: [c.id, a.id] }),
    ).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    expect(await wallet.getBalance(c.id)).toBe(5_000);
    expect(service.isInMatch(c.id)).toBe(false);
  });

  it('the database also blocks a second active match (e.g. from another server node)', async () => {
    const [a, b] = await twoPlayers();
    const c = await createUser(db, wallet);
    await newService().create({ source: 'queue', wagerCents: 500, userIds: [a.id, b.id] });
    // A separate instance doesn't know about the first match in memory.
    await expect(
      newService().create({ source: 'queue', wagerCents: 500, userIds: [a.id, c.id] }),
    ).rejects.toMatchObject({ code: 'ALREADY_COMMITTED' });
    expect(await wallet.getBalance(c.id)).toBe(5_000);
  });
});

describe('playing a match', () => {
  it('plays to the end, pays the winner the pot, and records every round', async () => {
    const [a, b] = await twoPlayers();
    const service = newService();
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 1_500,
      userIds: [a.id, b.id],
    });

    await playRound(service, matchId, a.id, b.id, 1, 'rock', 'scissors');
    await playRound(service, matchId, a.id, b.id, 2, 'paper', 'paper');
    await playRound(service, matchId, a.id, b.id, 3, 'scissors', 'paper');
    await playRound(service, matchId, a.id, b.id, 4, 'paper', 'rock');
    await waitFor(() => outbox.ofType(a.id, 'match:end').length > 0, 5_000, 'match:end');

    expect(outbox.last(a.id, 'match:end')?.d).toEqual({
      matchId,
      winner: 'me',
      reason: 'hearts',
      payoutCents: 3_000,
      balanceCents: 6_500,
    });
    expect(outbox.last(b.id, 'match:end')?.d).toMatchObject({
      winner: 'opp',
      payoutCents: 0,
      balanceCents: 3_500,
    });
    expect(await wallet.getBalance(a.id)).toBe(6_500);
    expect(await wallet.getBalance(b.id)).toBe(3_500);

    const [row] = await db.select().from(matches).where(eq(matches.id, matchId));
    expect(row).toMatchObject({ status: 'completed', winnerId: a.id, endReason: 'hearts' });
    const rounds = await db.select().from(matchRounds).where(eq(matchRounds.matchId, matchId));
    expect(rounds).toHaveLength(4);
    expect(rounds.find((r) => r.roundNo === 2)).toMatchObject({ cardP1: 'paper', loserSeat: null });
    const seats = await db.select().from(matchPlayers).where(eq(matchPlayers.matchId, matchId));
    expect(seats.every((s) => !s.isActive)).toBe(true);

    expect(service.isInMatch(a.id) || service.isInMatch(b.id)).toBe(false);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });

  it("never tells a player the opponent's card before the round resolves", async () => {
    const [a, b] = await twoPlayers();
    const service = newService();
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await roundStart(a.id, 1);

    outbox.clear();
    service.pick(a.id, { matchId, round: 1, card: 'scissors' });
    await service.idle();

    // b only learns that a locked in.
    expect(outbox.to(b.id)).toEqual([{ t: 'match:opponent_locked', d: { matchId, round: 1 } }]);
    expect(outbox.to(a.id)).toEqual([{ t: 'match:pick_ack', d: { matchId, round: 1 } }]);
    expect(JSON.stringify(outbox.sent)).not.toContain('scissors');
    expect(service.snapshotFor(b.id)).toMatchObject({ myPickLocked: false, oppPickLocked: true });
    expect(JSON.stringify(service.snapshotFor(b.id))).not.toContain('scissors');

    service.pick(b.id, { matchId, round: 1, card: 'paper' });
    await waitFor(() => outbox.ofType(b.id, 'match:round_result').length === 1);
    expect(outbox.last(b.id, 'match:round_result')?.d).toMatchObject({
      cards: { me: 'paper', opp: 'scissors' },
      autoPicked: { me: false, opp: false },
      loser: 'me',
      hearts: { me: 2, opp: 3 },
    });
  });

  it('rejects invalid picks with a clear error', async () => {
    const [a, b] = await twoPlayers();
    const c = await createUser(db, wallet);
    const service = newService();
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await roundStart(a.id, 1);

    expect(() => service.pick(c.id, { matchId, round: 1, card: 'rock' })).toThrow(AppError);
    expect(() =>
      service.pick(a.id, { matchId: crypto.randomUUID(), round: 1, card: 'rock' }),
    ).toThrow(/not in that match/);
    service.pick(a.id, { matchId, round: 1, card: 'rock' });
    expect(() => service.pick(a.id, { matchId, round: 1, card: 'paper' })).toThrow(
      /already locked/,
    );
    expect(() => service.pick(b.id, { matchId, round: 2, card: 'paper' })).toThrow(/not open/);
  });
});

describe('timeouts', () => {
  it('auto-picks a random card and tells both players', async () => {
    const [a, b] = await twoPlayers();
    const service = newService({ rng: sequenceRng([2]) }); // scissors
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await roundStart(a.id, 1);
    service.pick(a.id, { matchId, round: 1, card: 'rock' });

    await waitFor(() => outbox.ofType(a.id, 'match:round_result').length === 1, 2_000);
    expect(outbox.last(a.id, 'match:round_result')?.d).toMatchObject({
      cards: { me: 'rock', opp: 'scissors' },
      autoPicked: { me: false, opp: true },
      loser: 'opp',
    });
    expect(outbox.last(b.id, 'match:round_result')?.d.autoPicked).toEqual({ me: true, opp: false });
    const [r] = await db.select().from(matchRounds).where(eq(matchRounds.matchId, matchId));
    expect(r).toMatchObject({ autoPickedP1: false, autoPickedP2: true });
  });

  it('both players idle → match ends with no winner and both stakes refunded', async () => {
    const [a, b] = await twoPlayers();
    const service = newService({ rng: sequenceRng([0]) }); // always rock → ties
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 1_000,
      userIds: [a.id, b.id],
    });

    await waitFor(() => outbox.ofType(a.id, 'match:end').length === 1, 5_000, 'match:end');
    expect(outbox.last(a.id, 'match:end')?.d).toMatchObject({
      winner: null,
      reason: 'forfeit_afk',
      payoutCents: 1_000,
      balanceCents: 5_000,
    });
    expect(await wallet.getBalance(a.id)).toBe(5_000);
    expect(await wallet.getBalance(b.id)).toBe(5_000);
    const [row] = await db.select().from(matches).where(eq(matches.id, matchId));
    expect(row).toMatchObject({ status: 'completed', winnerId: null, endReason: 'forfeit_afk' });
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });
});

describe('crash recovery', () => {
  it('voids matches left active by a crash and refunds both players', async () => {
    const [a, b] = await twoPlayers();
    const crashed = newService();
    const matchId = await crashed.create({
      source: 'queue',
      wagerCents: 1_500,
      userIds: [a.id, b.id],
    });
    crashed.shutdown(); // process dies mid-match
    expect(await wallet.getBalance(a.id)).toBe(3_500);

    const restarted = newService();
    expect(await restarted.recoverOnBoot()).toBeGreaterThanOrEqual(1);

    expect(await wallet.getBalance(a.id)).toBe(5_000);
    expect(await wallet.getBalance(b.id)).toBe(5_000);
    const [row] = await db.select().from(matches).where(eq(matches.id, matchId));
    expect(row).toMatchObject({ status: 'voided', endReason: 'void_crash' });
    expect(await checkLedgerInvariants(db)).toEqual([]);

    // Both players are free to play again.
    await restarted.create({ source: 'queue', wagerCents: 500, userIds: [a.id, b.id] });
    expect(await wallet.getBalance(a.id)).toBe(4_500);
  });

  it('recovery is idempotent', async () => {
    const service = newService();
    await service.recoverOnBoot();
    const before = await checkLedgerInvariants(db);
    expect(await service.recoverOnBoot()).toBe(0);
    expect(await checkLedgerInvariants(db)).toEqual(before);
  });
});

describe('snapshotFor', () => {
  it('describes the live match for a reconnecting player', async () => {
    const [a, b] = await twoPlayers();
    const service = newService();
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await roundStart(a.id, 1);
    expect(service.snapshotFor(a.id)).toMatchObject({
      matchId,
      opponent: { id: b.id },
      round: 1,
      hearts: { me: 3, opp: 3 },
      myPickLocked: false,
      oppPickLocked: false,
    });
    expect(service.snapshotFor(crypto.randomUUID())).toBeNull();
  });
});

describe('settlement failures', () => {
  afterEach(() => vi.restoreAllMocks());

  async function playToWin(service: MatchService, a: string, b: string, matchId: string) {
    for (const round of [1, 2, 3]) {
      await playRound(service, matchId, a, b, round, 'rock', 'scissors');
    }
  }

  it('retries a failed payout until it commits, and alerts once', async () => {
    const [a, b] = await twoPlayers();
    const alerts = new RecordingAlerts();
    const service = newService({ alerts, settleRetryBaseMs: 10 });
    const realPayout = wallet.payout.bind(wallet);
    let failures = 0;
    vi.spyOn(wallet, 'payout').mockImplementation(async (...args) => {
      if (failures < 2) {
        failures++;
        throw new Error('connection to database lost');
      }
      return realPayout(...args);
    });

    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await playToWin(service, a.id, b.id, matchId);
    await waitFor(() => outbox.ofType(a.id, 'match:end').length === 1, 5_000, 'match:end');

    expect(failures).toBe(2);
    expect(alerts.raised).toEqual([
      { event: 'settlement_failed', details: expect.objectContaining({ matchId, attempt: 1 }) },
    ]);
    expect(outbox.last(a.id, 'match:end')?.d).toMatchObject({ winner: 'me', balanceCents: 5_500 });
    expect(await wallet.getBalance(b.id)).toBe(4_500);
    expect(service.isInMatch(a.id)).toBe(false);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });

  it('players stay in the match (money in escrow) while settlement keeps failing', async () => {
    const [a, b] = await twoPlayers();
    const service = newService({ settleRetryBaseMs: 10, settleRetryMaxMs: 20 });
    vi.spyOn(wallet, 'payout').mockRejectedValue(new Error('db down'));
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await playToWin(service, a.id, b.id, matchId);
    await new Promise((r) => setTimeout(r, 100));
    expect(service.isInMatch(a.id)).toBe(true);
    expect(outbox.ofType(a.id, 'match:end')).toHaveLength(0);
    expect(await wallet.accountBalance(accounts.escrow(matchId))).toBe(1_000);
  });

  it('a crash after the winner is decided still pays the winner on restart', async () => {
    const [a, b] = await twoPlayers();
    const service = newService({ settleRetryBaseMs: 10 });
    vi.spyOn(wallet, 'payout').mockRejectedValue(new Error('db down'));
    const matchId = await service.create({
      source: 'queue',
      wagerCents: 1_000,
      userIds: [a.id, b.id],
    });
    await playToWin(service, a.id, b.id, matchId);

    // The outcome is recorded even though the payout never committed...
    await waitForAsync(async () => {
      const [row] = await db.select().from(matches).where(eq(matches.id, matchId));
      return row?.endReason === 'hearts';
    });
    service.shutdown(); // ...then the process dies.
    vi.restoreAllMocks();

    const restarted = newService();
    expect(await restarted.recoverOnBoot()).toBeGreaterThanOrEqual(1);

    expect(await wallet.getBalance(a.id)).toBe(6_000); // won the $20 pot
    expect(await wallet.getBalance(b.id)).toBe(4_000); // NOT refunded
    const [row] = await db.select().from(matches).where(eq(matches.id, matchId));
    expect(row).toMatchObject({ status: 'completed', winnerId: a.id, endReason: 'hearts' });
    const seats = await db.select().from(matchPlayers).where(eq(matchPlayers.matchId, matchId));
    expect(seats.every((s) => !s.isActive)).toBe(true);
    expect(await checkLedgerInvariants(db)).toEqual([]);
  });
});
