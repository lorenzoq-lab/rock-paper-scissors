/**
 * ChallengeService — 1v1 invites between two players in the same lobby (context.md §2B).
 *
 * - Custom wager ($1–$50, whole dollars) and hearts (3–5, default: the lobby's setting).
 * - Expires after 30 s. The target accepts or declines; the challenger can cancel.
 * - One commitment at a time: a player is in at most one of {queue, pending challenge, match}.
 * - Accepting goes through the same MatchService.create as matchmaking (escrow both, all or
 *   nothing). Balance checks before that are only for UX; the escrow hold is authoritative.
 * - Leaving the lobby or disconnecting cancels the player's pending challenge.
 */
import { randomUUID } from 'node:crypto';
import { CHALLENGE_TTL_MS, type PublicPlayer } from '@rps/shared';
import { AppError } from '../http/errors';
import type { Outbox } from '../realtime/outbox';
import type { LobbyService } from './lobby';
import { DRAINING_MESSAGE, type MatchService } from './match';
import type { MatchmakingService } from './matchmaking';
import { InsufficientFundsError, type WalletService } from './wallet';

type Outcome = 'accepted' | 'declined' | 'expired' | 'cancelled' | 'insufficient_funds';

interface Challenge {
  id: string;
  from: PublicPlayer;
  to: PublicPlayer;
  slug: string;
  wagerCents: number;
  hearts: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface ChallengeOptions {
  ttlMs?: number;
  now?: () => number;
  log?: { error(obj: object, msg: string): void };
}

export class ChallengeService {
  private readonly byId = new Map<string, Challenge>();
  /** userId → the one pending challenge they are part of (as sender or target). */
  private readonly byUser = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly log: NonNullable<ChallengeOptions['log']>;

  constructor(
    private readonly matches: MatchService,
    private readonly matchmaking: MatchmakingService,
    private readonly lobbies: LobbyService,
    private readonly wallet: WalletService,
    private readonly outbox: Outbox,
    options: ChallengeOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? CHALLENGE_TTL_MS;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? { error: () => {} };
    lobbies.onLeave((userId) => this.userGone(userId));
  }

  hasPending(userId: string): boolean {
    return this.byUser.has(userId);
  }

  async send(
    from: PublicPlayer,
    input: { toUserId: string; wagerCents: number; hearts?: number | undefined },
  ): Promise<void> {
    if (this.matches.isDraining) throw new AppError('INVALID_STATE', DRAINING_MESSAGE);
    if (input.toUserId === from.id)
      throw new AppError('BAD_REQUEST', 'You cannot challenge yourself.');
    const slug = this.lobbies.lobbyOf(from.id);
    if (!slug) throw new AppError('INVALID_STATE', 'Join a lobby to challenge players.');
    this.assertFree(from.id, input.toUserId, slug);

    const balance = (await this.wallet.getBalance(from.id)) ?? 0;
    if (balance < input.wagerCents) {
      throw new AppError('INSUFFICIENT_FUNDS', 'You cannot afford that wager.');
    }
    this.assertFree(from.id, input.toUserId, slug); // re-check after the await

    const to = this.lobbies.memberOf(slug, input.toUserId);
    if (!to) throw new AppError('INVALID_STATE', 'That player is not in your lobby.');

    const id = randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    const challenge: Challenge = {
      id,
      from,
      to,
      slug,
      wagerCents: input.wagerCents,
      hearts: input.hearts ?? this.lobbies.defaultHeartsOf(slug),
      expiresAt,
      timer: setTimeout(() => this.resolve(id, 'expired'), this.ttlMs),
    };
    challenge.timer.unref?.();
    this.byId.set(id, challenge);
    this.byUser.set(from.id, id);
    this.byUser.set(to.id, id);

    const d = {
      challengeId: id,
      wagerCents: challenge.wagerCents,
      hearts: challenge.hearts,
      expiresAt,
    };
    this.outbox.send(from.id, { t: 'challenge:sent', d: { ...d, to } });
    this.outbox.send(to.id, { t: 'challenge:received', d: { ...d, from } });
  }

  cancel(userId: string, challengeId: string): void {
    const c = this.byId.get(challengeId);
    if (!c || c.from.id !== userId) throw new AppError('NOT_FOUND', 'No such challenge.');
    this.resolve(challengeId, 'cancelled');
  }

  async respond(userId: string, input: { challengeId: string; accept: boolean }): Promise<void> {
    const c = this.byId.get(input.challengeId);
    if (!c || c.to.id !== userId) {
      throw new AppError('CHALLENGE_EXPIRED', 'This challenge is no longer available.');
    }
    if (!input.accept) {
      this.resolve(c.id, 'declined');
      return;
    }

    // UX check for the person accepting (they know their own balance). The challenge stays
    // open so they can still decline.
    const balance = (await this.wallet.getBalance(userId)) ?? 0;
    if (balance < c.wagerCents) {
      throw new AppError('INSUFFICIENT_FUNDS', 'You cannot afford this wager.');
    }
    if (this.byId.get(c.id) !== c) {
      throw new AppError('CHALLENGE_EXPIRED', 'This challenge is no longer available.');
    }

    // Take it off the books synchronously, then start the match (which reserves both
    // players synchronously before its first await — so nothing can slip in between).
    this.remove(c);
    try {
      await this.matches.create({
        source: 'lobby_challenge',
        lobbyId: this.lobbies.idOf(c.slug),
        wagerCents: c.wagerCents,
        hearts: c.hearts,
        userIds: [c.from.id, c.to.id],
      });
      this.notify(c, 'accepted');
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        this.notify(c, 'insufficient_funds');
        return;
      }
      this.notify(c, 'cancelled');
      if (!(err instanceof AppError))
        this.log.error({ err, challengeId: c.id }, 'challenge match failed');
      throw err instanceof AppError ? err : new AppError('INTERNAL', 'Could not start the match.');
    }
  }

  /** The player left their lobby or disconnected: cancel their pending challenge. */
  userGone(userId: string): void {
    const id = this.byUser.get(userId);
    if (id) this.resolve(id, 'cancelled');
  }

  shutdown(): void {
    for (const c of this.byId.values()) clearTimeout(c.timer);
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private assertFree(fromId: string, toId: string, slug: string) {
    if (this.matches.isInMatch(fromId))
      throw new AppError('ALREADY_COMMITTED', 'You are in a match.');
    if (this.matchmaking.poolOf(fromId) !== null) {
      throw new AppError('ALREADY_COMMITTED', 'Leave the matchmaking queue first.');
    }
    if (this.byUser.has(fromId)) {
      throw new AppError('ALREADY_COMMITTED', 'You already have a pending challenge.');
    }
    if (this.lobbies.lobbyOf(toId) !== slug) {
      throw new AppError('INVALID_STATE', 'That player is not in your lobby.');
    }
    if (
      this.matches.isInMatch(toId) ||
      this.matchmaking.poolOf(toId) !== null ||
      this.byUser.has(toId)
    ) {
      throw new AppError('ALREADY_COMMITTED', 'That player is busy right now.');
    }
  }

  private resolve(id: string, outcome: Outcome) {
    const c = this.byId.get(id);
    if (!c) return;
    this.remove(c);
    this.notify(c, outcome);
  }

  private remove(c: Challenge) {
    clearTimeout(c.timer);
    this.byId.delete(c.id);
    if (this.byUser.get(c.from.id) === c.id) this.byUser.delete(c.from.id);
    if (this.byUser.get(c.to.id) === c.id) this.byUser.delete(c.to.id);
  }

  private notify(c: Challenge, outcome: Outcome) {
    const message = { t: 'challenge:resolved' as const, d: { challengeId: c.id, outcome } };
    this.outbox.send(c.from.id, message);
    this.outbox.send(c.to.id, message);
  }
}
