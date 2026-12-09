/**
 * MatchmakingService — public $5 / $10 / $15 pools (context.md §2A).
 *
 * - FIFO per pool; two players in the same pool are paired into a match automatically.
 * - Joining checks the balance (soft check, for UX). The authoritative check is the escrow
 *   hold inside MatchService.create — if a player can no longer cover the stake at pairing
 *   time, they are dropped and their opponent goes back to the FRONT of the queue.
 * - Live counts are broadcast to everyone, throttled, and only when they change.
 * - Queue state is in memory: no money is locked while queuing. (Redis later, for multiple nodes.)
 */
import { QUEUE_COUNTS_THROTTLE_MS, QUEUE_POOLS_CENTS, type QueuePoolCents } from '@jnp/shared';
import { AppError } from '../http/errors';
import type { Outbox } from '../realtime/outbox';
import { DRAINING_MESSAGE, type MatchService } from './match';
import { InsufficientFundsError, type WalletService } from './wallet';

export interface MatchmakingOptions {
  throttleMs?: number;
  /** Extra 'busy' check (e.g. a pending lobby challenge): one commitment at a time. */
  isBusy?: (userId: string) => boolean;
  log?: { error(obj: object, msg: string): void };
}

export class MatchmakingService {
  private readonly queues = new Map<QueuePoolCents, string[]>(
    QUEUE_POOLS_CENTS.map((p) => [p, []]),
  );
  private readonly poolByUser = new Map<string, QueuePoolCents>();
  private countsTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCounts = '';
  private readonly throttleMs: number;
  private readonly log: NonNullable<MatchmakingOptions['log']>;

  constructor(
    private readonly matches: MatchService,
    private readonly wallet: WalletService,
    private readonly outbox: Outbox,
    private readonly options: MatchmakingOptions = {},
  ) {
    this.throttleMs = options.throttleMs ?? QUEUE_COUNTS_THROTTLE_MS;
    this.log = options.log ?? { error: () => {} };
  }

  poolOf(userId: string): QueuePoolCents | null {
    return this.poolByUser.get(userId) ?? null;
  }

  counts(): Record<string, number> {
    return Object.fromEntries([...this.queues].map(([pool, q]) => [String(pool), q.length]));
  }

  async join(userId: string, pool: QueuePoolCents): Promise<void> {
    this.assertNotInMatch(userId);
    const current = this.poolByUser.get(userId);
    if (current === pool) {
      this.outbox.send(userId, { t: 'queue:joined', d: { pool } });
      return;
    }

    const balance = (await this.wallet.getBalance(userId)) ?? 0;
    if (balance < pool) {
      throw new AppError(
        'INSUFFICIENT_FUNDS',
        `You need at least $${pool / 100} to join this pool.`,
      );
    }
    this.assertNotInMatch(userId); // re-check: state may have changed during the await

    // Switching pools moves the player.
    if (this.remove(userId)) {
      this.outbox.send(userId, { t: 'queue:left', d: { pool: current! } });
    }
    this.queues.get(pool)!.push(userId);
    this.poolByUser.set(userId, pool);
    this.outbox.send(userId, { t: 'queue:joined', d: { pool } });
    this.scheduleCounts();
    void this.pair(pool);
  }

  leave(userId: string): void {
    const pool = this.poolByUser.get(userId);
    if (pool === undefined) return;
    this.remove(userId);
    this.outbox.send(userId, { t: 'queue:left', d: { pool } });
    this.scheduleCounts();
  }

  /** Socket closed: drop from the queue silently (no money is involved). */
  disconnect(userId: string): void {
    if (this.remove(userId)) this.scheduleCounts();
  }

  shutdown(): void {
    if (this.countsTimer) clearTimeout(this.countsTimer);
    this.countsTimer = null;
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /** Deploy: empty every queue and tell the players why (no money is held while queued). */
  drain(): void {
    for (const [pool, q] of this.queues) {
      for (const userId of q.splice(0)) {
        this.poolByUser.delete(userId);
        this.drop(userId, pool, 'INVALID_STATE', DRAINING_MESSAGE);
      }
    }
    this.scheduleCounts();
  }

  private assertNotInMatch(userId: string) {
    if (this.matches.isDraining) throw new AppError('INVALID_STATE', DRAINING_MESSAGE);
    if (this.matches.isInMatch(userId)) {
      throw new AppError('ALREADY_COMMITTED', 'You are already in a match.');
    }
    if (this.options.isBusy?.(userId)) {
      throw new AppError('ALREADY_COMMITTED', 'Finish or cancel your pending challenge first.');
    }
  }

  private remove(userId: string): boolean {
    const pool = this.poolByUser.get(userId);
    if (pool === undefined) return false;
    const q = this.queues.get(pool)!;
    q.splice(q.indexOf(userId), 1);
    this.poolByUser.delete(userId);
    return true;
  }

  /**
   * Pairs everyone waiting, two at a time, and starts the matches CONCURRENTLY (each escrow
   * transaction can use its own DB connection). Players are taken off the queue synchronously
   * and MatchService.create reserves them synchronously, so nobody can be paired twice.
   * Resolves when every match started here has been created (or failed).
   */
  private async pair(pool: QueuePoolCents): Promise<void> {
    const q = this.queues.get(pool)!;
    const starts: Promise<void>[] = [];
    while (q.length >= 2) {
      const a = q.shift()!;
      const b = q.shift()!;
      this.poolByUser.delete(a);
      this.poolByUser.delete(b);
      starts.push(this.startMatch(pool, a, b));
    }
    if (starts.length) this.scheduleCounts();
    await Promise.all(starts);
  }

  private async startMatch(pool: QueuePoolCents, a: string, b: string): Promise<void> {
    try {
      await this.matches.create({ source: 'queue', wagerCents: pool, userIds: [a, b] });
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        const broke = err.userId;
        const ok = broke === a ? b : a;
        this.drop(
          broke,
          pool,
          'INSUFFICIENT_FUNDS',
          `You need at least $${pool / 100} for this pool.`,
        );
        if (!this.matches.isInMatch(ok) && !this.poolByUser.has(ok)) {
          this.queues.get(pool)!.unshift(ok); // back to the front: they did nothing wrong
          this.poolByUser.set(ok, pool);
          this.scheduleCounts();
          await this.pair(pool); // someone may already be waiting for them
        }
        return;
      }
      const code = err instanceof AppError ? err.code : 'INTERNAL';
      if (code === 'INTERNAL') this.log.error({ err, pool, a, b }, 'pairing failed');
      for (const u of [a, b]) {
        if (!this.matches.isInMatch(u)) this.drop(u, pool, code, 'Could not start the match.');
      }
    }
  }

  private drop(userId: string, pool: QueuePoolCents, code: AppError['code'], message: string) {
    this.outbox.send(userId, { t: 'error', d: { code, message } });
    this.outbox.send(userId, { t: 'queue:left', d: { pool } });
  }

  private scheduleCounts(): void {
    if (this.countsTimer) return;
    this.countsTimer = setTimeout(() => {
      this.countsTimer = null;
      const counts = this.counts();
      const key = JSON.stringify(counts);
      if (key === this.lastCounts) return;
      this.lastCounts = key;
      this.outbox.broadcast({ t: 'queue:counts', d: { counts } });
    }, this.throttleMs);
  }
}
