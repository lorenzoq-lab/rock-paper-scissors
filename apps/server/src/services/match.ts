/**
 * MatchService — runs live 1v1 matches (context.md §4, §6).
 *
 *   create()  → one DB txn: match row + both seats + escrow both stakes (all or nothing)
 *   events    → game-core `step()` (pure) → effects → persisted + sent through the Outbox
 *   timers    → one per match, scheduled at the engine's `resolveAt`
 *   settle    → one DB txn: payout (or refund) + match completed + seats released
 *
 * Ordering: engine steps run synchronously when an event arrives (so arrival order is the
 * order of play); their effects run on a per-match promise chain (so DB writes and messages
 * for one match never interleave). Opponent cards are only ever sent in `match:round_result`.
 */
import { randomInt } from 'node:crypto';
import {
  createMatch,
  createMatchConfig,
  forSeat,
  otherSeat,
  SEATS,
  sideFor,
  step,
  type MatchConfig,
  type MatchEffect,
  type MatchState,
  type Rng,
  type RejectReason,
  type Seat,
  type StepResult,
} from '@rps/game-core';
import type { Card, PublicPlayer, ServerMessageOf } from '@rps/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { PG_UNIQUE_VIOLATION, pgErrorCode, type Db } from '../db/client';
import { matches, matchPlayers, matchRounds, users } from '../db/schema';
import { AppError } from '../http/errors';
import type { Alerts } from '../ops/alerts';
import type { Outbox } from '../realtime/outbox';
import { LedgerError, type WalletService } from './wallet';

export const cryptoRng: Rng = { int: (maxExclusive) => randomInt(maxExclusive) };

type ActiveMatchSnapshot = NonNullable<ServerMessageOf<'session:state'>['d']['activeMatch']>;

interface LiveMatch {
  id: string;
  wagerCents: number;
  potCents: number;
  seats: Record<Seat, PublicPlayer>;
  state: MatchState;
  timer: ReturnType<typeof setTimeout> | null;
  /** Serializes this match's async side effects. */
  work: Promise<void>;
}

export interface CreateMatchInput {
  source: 'queue' | 'lobby_challenge';
  wagerCents: number;
  hearts?: number;
  /** [seat 1, seat 2] */
  userIds: readonly [string, string];
  lobbyId?: string | null;
}

/** Instrumentation hooks (wired to Prometheus metrics in app.ts). */
export interface MatchMetrics {
  matchStarted(source: string): void;
  matchSettled(reason: string): void;
  /** Event that decided the round → round_result sent (includes the DB write). */
  roundResolvedMs(ms: number): void;
  /** match_ended → money settled + match:end sent. */
  settleMs(ms: number): void;
}

export interface MatchServiceOptions {
  /** Overrides for round timing etc. (tests use short rounds). */
  config?: Partial<MatchConfig>;
  rng?: Rng;
  now?: () => number;
  log?: { info(obj: object, msg: string): void; error(obj: object, msg: string): void };
  alerts?: Alerts;
  metrics?: MatchMetrics;
  /** First retry delay when settlement fails (doubles each attempt, capped). */
  settleRetryBaseMs?: number;
  settleRetryMaxMs?: number;
}

const PICK_REJECTIONS: Record<RejectReason, string> = {
  not_started: 'The round has not started yet.',
  already_started: 'The match already started.',
  match_over: 'The match is over.',
  wrong_round: 'That round is not open.',
  already_picked: 'You already locked in a card this round.',
  not_open: 'The round has not opened yet.',
  too_late: 'Too late — the round closed.',
  too_early: 'Too early.',
};

const SEAT_NUMBER: Record<Seat, 1 | 2> = { p1: 1, p2: 2 };

export const DRAINING_MESSAGE = 'The server is restarting for an update — try again in a minute.';

export class MatchService {
  private readonly live = new Map<string, LiveMatch>();
  /** userId → matchId, or PENDING while the match is being created. */
  private readonly byUser = new Map<string, string>();
  private static readonly PENDING = 'pending';

  private readonly rng: Rng;
  private readonly now: () => number;
  private readonly log: NonNullable<MatchServiceOptions['log']>;
  private readonly alerts: Alerts;
  private stopped = false;
  private draining = false;
  private readonly statusListeners = new Set<(userIds: readonly string[]) => void>();

  constructor(
    private readonly db: Db,
    private readonly wallet: WalletService,
    private readonly outbox: Outbox,
    private readonly options: MatchServiceOptions = {},
  ) {
    this.rng = options.rng ?? cryptoRng;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? { info: () => {}, error: () => {} };
    this.alerts = options.alerts ?? { alert: () => {} };
  }

  /** Called after players enter or leave a match (e.g. so lobbies can show "in a match"). */
  onStatusChange(listener: (userIds: readonly string[]) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private notifyStatus(userIds: readonly string[]) {
    // Deferred so listeners see the updated state, and never run inside our own code path.
    queueMicrotask(() => {
      for (const l of this.statusListeners) l(userIds);
    });
  }

  // ── Queries ────────────────────────────────────────────────────────────

  /** True while the user is in (or being placed into) a match. */
  isInMatch(userId: string): boolean {
    return this.byUser.has(userId);
  }

  get activeCount(): number {
    return this.live.size;
  }

  /** True after startDraining(): no new matches; live ones play out. */
  get isDraining(): boolean {
    return this.draining;
  }

  /**
   * Deploy/shutdown step 1: refuse new matches. Live matches keep running; call
   * `waitForIdle` before closing so nobody's match is interrupted.
   */
  startDraining(): void {
    this.draining = true;
  }

  /** Resolves when no match is live, or after `timeoutMs` (returns how many are left). */
  async waitForIdle(timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    while (this.live.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.live.size;
  }

  snapshotFor(userId: string): ActiveMatchSnapshot | null {
    const m = this.findLive(userId);
    if (!m) return null;
    const seat = this.seatOf(m, userId);
    const s = m.state;
    const inRound = s.phase === 'in_round' ? s.round : null;
    return {
      matchId: m.id,
      opponent: m.seats[otherSeat(seat)],
      wagerCents: m.wagerCents,
      potCents: m.potCents,
      round: inRound?.number ?? 0,
      heartsMax: s.config.hearts,
      hearts: s.phase === 'ready' ? { me: 0, opp: 0 } : forSeat(s.hearts, seat),
      opensAtServerTs: inRound?.opensAt ?? null,
      deadlineServerTs: inRound?.deadline ?? null,
      myPickLocked: inRound ? inRound.picks[seat] !== null : false,
      oppPickLocked: inRound ? inRound.picks[otherSeat(seat)] !== null : false,
    };
  }

  // ── Commands ───────────────────────────────────────────────────────────

  /**
   * Creates the match and escrows both stakes atomically. Throws InsufficientFundsError
   * (naming the player who can't cover it) or AppError('ALREADY_COMMITTED'); either way no
   * money moves and neither player is left committed.
   */
  async create(input: CreateMatchInput): Promise<string> {
    const [a, b] = input.userIds;
    if (this.draining) throw new AppError('INVALID_STATE', DRAINING_MESSAGE);
    if (a === b) throw new AppError('BAD_REQUEST', 'A player cannot play themselves.');
    for (const u of input.userIds) {
      if (this.byUser.has(u))
        throw new AppError('ALREADY_COMMITTED', 'Player is already in a match.');
    }
    const config = createMatchConfig({
      ...this.options.config,
      ...(input.hearts && { hearts: input.hearts }),
    });

    // Reserve both players synchronously so no concurrent create can grab them.
    this.byUser.set(a, MatchService.PENDING);
    this.byUser.set(b, MatchService.PENDING);

    let matchId: string;
    let balances: Map<string, number>;
    let seats: Record<Seat, PublicPlayer>;
    try {
      const rows = await this.db
        .select({ id: users.id, username: users.username, avatar: users.avatar })
        .from(users)
        .where(inArray(users.id, [a, b]));
      const find = (id: string) => {
        const row = rows.find((r) => r.id === id);
        if (!row) throw new AppError('NOT_FOUND', 'Player not found.');
        return row;
      };
      seats = { p1: find(a), p2: find(b) };

      ({ matchId, balances } = await this.wallet.transaction(async (tx) => {
        const [match] = await tx
          .insert(matches)
          .values({
            source: input.source,
            lobbyId: input.lobbyId ?? null,
            wagerCents: input.wagerCents,
            potCents: input.wagerCents * 2,
            hearts: config.hearts,
            roundMs: config.roundMs,
            status: 'active',
            startedAt: new Date(this.now()),
          })
          .returning({ id: matches.id });
        if (!match) throw new Error('match insert returned nothing');

        await tx.insert(matchPlayers).values([
          { matchId: match.id, userId: a, seat: 1, heartsLeft: config.hearts },
          { matchId: match.id, userId: b, seat: 2, heartsLeft: config.hearts },
        ]);
        const hold = await this.wallet.holdWagers(
          match.id,
          [
            { userId: a, cents: input.wagerCents },
            { userId: b, cents: input.wagerCents },
          ],
          tx,
        );
        return { matchId: match.id, balances: hold.balances };
      }));
    } catch (err) {
      this.byUser.delete(a);
      this.byUser.delete(b);
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new AppError('ALREADY_COMMITTED', 'Player is already in a match.');
      }
      throw err;
    }

    const live: LiveMatch = {
      id: matchId,
      wagerCents: input.wagerCents,
      potCents: input.wagerCents * 2,
      seats,
      state: createMatch(config),
      timer: null,
      work: Promise.resolve(),
    };
    this.live.set(matchId, live);
    this.notifyStatus([a, b]);
    this.byUser.set(a, matchId);
    this.byUser.set(b, matchId);
    this.log.info({ matchId, a, b, wagerCents: input.wagerCents }, 'match created');
    this.options.metrics?.matchStarted(input.source);

    for (const seat of SEATS) {
      const player = seats[seat];
      this.outbox.send(player.id, {
        t: 'wallet:balance',
        d: { balanceCents: balances.get(player.id) ?? 0 },
      });
      this.outbox.send(player.id, {
        t: 'match:found',
        d: {
          matchId,
          opponent: seats[otherSeat(seat)],
          wagerCents: live.wagerCents,
          potCents: live.potCents,
          hearts: config.hearts,
          seat: SEAT_NUMBER[seat],
        },
      });
    }

    this.apply(live, step(live.state, { type: 'start', now: this.now() }, this.rng));
    return matchId;
  }

  /** A player locks in a card. Throws AppError('INVALID_STATE') if the pick is not allowed. */
  pick(userId: string, input: { matchId: string; round: number; card: Card }): void {
    const live = this.findLive(userId);
    if (!live || live.id !== input.matchId) {
      throw new AppError('INVALID_STATE', 'You are not in that match.');
    }
    const result = step(
      live.state,
      {
        type: 'pick',
        seat: this.seatOf(live, userId),
        round: input.round,
        card: input.card,
        now: this.now(),
      },
      this.rng,
    );
    if (!result.ok) throw new AppError('INVALID_STATE', PICK_REJECTIONS[result.reason]);
    this.apply(live, result);
  }

  /**
   * Cleans up matches left unfinished by a crash or restart. Must run before the server
   * accepts connections.
   *  - Outcome already recorded (the match ended, settlement didn't commit) → finish the
   *    settlement as decided: the winner still gets paid.
   *  - Otherwise (interrupted mid-play) → void the match and refund both stakes.
   */
  async recoverOnBoot(): Promise<number> {
    const stale = await this.db
      .select({ id: matches.id, winnerId: matches.winnerId, endReason: matches.endReason })
      .from(matches)
      .where(inArray(matches.status, ['pending', 'active']));

    for (const { id, winnerId, endReason } of stale) {
      if (endReason === 'hearts' || endReason === 'forfeit_afk') {
        await this.settleInDb(id, winnerId, endReason);
        this.log.info({ matchId: id, winnerId, endReason }, 'completed interrupted settlement');
        continue;
      }
      await this.wallet.transaction(async (tx) => {
        try {
          await this.wallet.refund(id, tx);
        } catch (err) {
          if (!(err instanceof LedgerError)) throw err; // no hold → nothing to refund
        }
        await tx
          .update(matches)
          .set({ status: 'voided', endReason: 'void_crash', endedAt: new Date(this.now()) })
          .where(eq(matches.id, id));
        await tx.update(matchPlayers).set({ isActive: false }).where(eq(matchPlayers.matchId, id));
      });
      this.log.info({ matchId: id }, 'voided stale match and refunded stakes');
    }
    return stale.length;
  }

  /** Resolves when every match's queued side effects have run (tests, shutdown). */
  async idle(): Promise<void> {
    await Promise.all([...this.live.values()].map((m) => m.work));
  }

  /**
   * Stops timers and settlement retries. Unfinished matches are handled by `recoverOnBoot`
   * on the next start (settled if their outcome was recorded, otherwise voided + refunded).
   */
  shutdown(): void {
    this.stopped = true;
    for (const m of this.live.values()) if (m.timer) clearTimeout(m.timer);
  }

  // ── Engine plumbing ────────────────────────────────────────────────────

  private apply(live: LiveMatch, result: StepResult): void {
    if (!result.ok) return; // e.g. a stale timer for a round that already resolved
    live.state = result.state;

    for (const e of result.effects) {
      if (e.type === 'round_started') this.schedule(live, e.round, e.resolveAt);
      if (e.type === 'match_ended' && live.timer) {
        clearTimeout(live.timer);
        live.timer = null;
      }
    }

    const decidedAt = performance.now();
    live.work = live.work
      .then(() => this.runEffects(live, result.effects, decidedAt))
      .catch((err) => this.log.error({ err, matchId: live.id }, 'match side effect failed'));
  }

  private schedule(live: LiveMatch, round: number, resolveAt: number): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(
      () => {
        live.timer = null;
        this.apply(live, step(live.state, { type: 'deadline', round, now: this.now() }, this.rng));
      },
      Math.max(0, resolveAt - this.now()),
    );
  }

  private async runEffects(
    live: LiveMatch,
    effects: readonly MatchEffect[],
    decidedAt: number,
  ): Promise<void> {
    for (const e of effects) {
      switch (e.type) {
        case 'round_started':
          for (const seat of SEATS) {
            this.outbox.send(live.seats[seat].id, {
              t: 'match:round_start',
              d: {
                matchId: live.id,
                round: e.round,
                opensAtServerTs: e.opensAt,
                deadlineServerTs: e.deadline,
                hearts: forSeat(e.hearts, seat),
              },
            });
          }
          break;

        case 'pick_locked': {
          const d = { matchId: live.id, round: e.round };
          // The opponent learns THAT you locked in — never WHAT you picked.
          this.outbox.send(live.seats[e.seat].id, { t: 'match:pick_ack', d });
          this.outbox.send(live.seats[otherSeat(e.seat)].id, { t: 'match:opponent_locked', d });
          break;
        }

        case 'round_resolved':
          await this.db.insert(matchRounds).values({
            matchId: live.id,
            roundNo: e.round,
            cardP1: e.cards.p1,
            cardP2: e.cards.p2,
            autoPickedP1: e.autoPicked.p1,
            autoPickedP2: e.autoPicked.p2,
            loserSeat: e.loser ? SEAT_NUMBER[e.loser] : null,
          });
          for (const seat of SEATS) {
            this.outbox.send(live.seats[seat].id, {
              t: 'match:round_result',
              d: {
                matchId: live.id,
                round: e.round,
                cards: forSeat(e.cards, seat),
                autoPicked: forSeat(e.autoPicked, seat),
                loser: sideFor(e.loser, seat),
                hearts: forSeat(e.hearts, seat),
              },
            });
          }
          this.options.metrics?.roundResolvedMs(performance.now() - decidedAt);
          break;

        case 'match_ended': {
          const t0 = performance.now();
          await this.settle(live, e);
          this.options.metrics?.settleMs(performance.now() - t0);
          break;
        }
      }
    }
  }

  private async settle(
    live: LiveMatch,
    e: Extract<MatchEffect, { type: 'match_ended' }>,
  ): Promise<void> {
    const winnerId = e.winner ? live.seats[e.winner].id : null;
    const heartsByUser = new Map(SEATS.map((s) => [live.seats[s].id, e.hearts[s]]));

    const balances = await this.retryUntilDone(live.id, async () => {
      // 1. Make the outcome durable first, so a crash before step 2 commits is settled as
      //    decided on the next boot — never refunded away from the winner.
      await this.db
        .update(matches)
        .set({ winnerId, endReason: e.reason })
        .where(and(eq(matches.id, live.id), eq(matches.status, 'active')));
      // 2. Move the money and close the match (idempotent: safe to retry).
      return this.settleInDb(live.id, winnerId, e.reason, heartsByUser);
    });
    if (!balances) return; // shutting down — recoverOnBoot finishes it on next start

    this.live.delete(live.id);
    for (const seat of SEATS) this.byUser.delete(live.seats[seat].id);
    this.notifyStatus(SEATS.map((s) => live.seats[s].id));
    this.log.info({ matchId: live.id, winnerId, reason: e.reason }, 'match settled');
    this.options.metrics?.matchSettled(e.reason);

    for (const seat of SEATS) {
      const userId = live.seats[seat].id;
      const balanceCents = balances.get(userId) ?? (await this.wallet.getBalance(userId)) ?? 0;
      const payoutCents =
        winnerId === null ? live.wagerCents : winnerId === userId ? live.potCents : 0;
      this.outbox.send(userId, {
        t: 'match:end',
        d: {
          matchId: live.id,
          winner: sideFor(e.winner, seat),
          reason: e.reason,
          payoutCents,
          balanceCents,
        },
      });
      this.outbox.send(userId, { t: 'wallet:balance', d: { balanceCents } });
    }
  }

  /**
   * Payout (or refund when there is no winner) + mark completed + release seats, in one
   * money transaction. Idempotent thanks to the `settle:<matchId>` ledger key.
   */
  private async settleInDb(
    matchId: string,
    winnerId: string | null,
    reason: 'hearts' | 'forfeit_afk',
    heartsByUser?: Map<string, number>,
  ): Promise<Map<string, number>> {
    return this.wallet.transaction(async (tx) => {
      const result = winnerId
        ? await this.wallet.payout(matchId, winnerId, tx)
        : await this.wallet.refund(matchId, tx);
      await tx
        .update(matches)
        .set({ status: 'completed', winnerId, endReason: reason, endedAt: new Date(this.now()) })
        .where(eq(matches.id, matchId));
      if (heartsByUser) {
        for (const [userId, heartsLeft] of heartsByUser) {
          await tx
            .update(matchPlayers)
            .set({ isActive: false, heartsLeft })
            .where(and(eq(matchPlayers.matchId, matchId), eq(matchPlayers.userId, userId)));
        }
      } else {
        await tx
          .update(matchPlayers)
          .set({ isActive: false })
          .where(eq(matchPlayers.matchId, matchId));
      }
      return result.balances;
    });
  }

  /**
   * Retries `fn` with capped exponential backoff until it succeeds. Money is already in
   * escrow, so giving up is not an option: the players stay in the match (and can't queue)
   * until it settles. Alerts on the first failure and every 10th after that.
   * Returns null if the service is shut down first.
   */
  private async retryUntilDone<T>(matchId: string, fn: () => Promise<T>): Promise<T | null> {
    const base = this.options.settleRetryBaseMs ?? 500;
    const max = this.options.settleRetryMaxMs ?? 30_000;
    for (let attempt = 1; ; attempt++) {
      if (this.stopped) return null;
      try {
        return await fn();
      } catch (err) {
        const delay = Math.min(max, base * 2 ** (attempt - 1));
        this.log.error({ err, matchId, attempt, retryInMs: delay }, 'settlement failed');
        if (attempt === 1 || attempt % 10 === 0) {
          this.alerts.alert('settlement_failed', { matchId, attempt, error: String(err) });
        }
        await new Promise((resolve) => setTimeout(resolve, delay).unref?.());
      }
    }
  }

  private findLive(userId: string): LiveMatch | null {
    const id = this.byUser.get(userId);
    return id ? (this.live.get(id) ?? null) : null;
  }

  private seatOf(live: LiveMatch, userId: string): Seat {
    return live.seats.p1.id === userId ? 'p1' : 'p2';
  }
}
