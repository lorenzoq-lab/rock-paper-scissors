/**
 * LobbyService — public lobbies (context.md §2B).
 *
 * - The lobby row (slug, host, default hearts, open/closed) lives in the DB, so shareable links
 *   survive restarts. Who is IN a lobby (presence) is in memory: it's tied to live sockets.
 * - Max 8 players. A player is in at most one lobby; joining another leaves the first.
 * - Host leaves → host passes to the longest-present member.
 * - Empty lobby → closed after a grace period (so a page refresh doesn't kill it).
 * - Every change re-sends the full `lobby:state` to all members (≤ 8, tiny), and a throttled
 *   `lobbies:directory` to everyone browsing the lobby list.
 */
import { randomBytes } from 'node:crypto';
import {
  HEARTS_DEFAULT,
  LOBBY_MAX_PLAYERS,
  QUEUE_COUNTS_THROTTLE_MS,
  type LobbyPlayer,
  type LobbySummary,
  type PublicPlayer,
} from '@jnp/shared';
import { eq } from 'drizzle-orm';
import { PG_UNIQUE_VIOLATION, pgErrorCode, type Db } from '../db/client';
import { lobbies, users } from '../db/schema';
import { AppError } from '../http/errors';
import type { Outbox } from '../realtime/outbox';
import type { MatchService } from './match';

interface LiveLobby {
  id: string;
  slug: string;
  host: PublicPlayer;
  defaultHearts: number;
  maxPlayers: number;
  /** Insertion order = arrival order (used for host transfer). */
  members: Map<string, PublicPlayer>;
  emptyTimer: ReturnType<typeof setTimeout> | null;
}

export interface LobbyOptions {
  /** How long an empty lobby stays open (refresh / reconnect grace). */
  emptyCloseMs?: number;
  directoryThrottleMs?: number;
  log?: { info(obj: object, msg: string): void; error(obj: object, msg: string): void };
}

/** Lowercase base-32 slug, e.g. "k3m9x2qa". Unguessable enough for public lobby links. */
function newSlug(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  return [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join('');
}

export class LobbyService {
  private readonly bySlug = new Map<string, LiveLobby>();
  private readonly lobbyByUser = new Map<string, string>();
  private readonly directorySubscribers = new Set<string>();
  private readonly leaveListeners = new Set<(userId: string, slug: string) => void>();
  private directoryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly emptyCloseMs: number;
  private readonly throttleMs: number;
  private readonly log: NonNullable<LobbyOptions['log']>;

  constructor(
    private readonly db: Db,
    private readonly matches: MatchService,
    private readonly outbox: Outbox,
    options: LobbyOptions = {},
  ) {
    this.emptyCloseMs = options.emptyCloseMs ?? 60_000;
    this.throttleMs = options.directoryThrottleMs ?? QUEUE_COUNTS_THROTTLE_MS;
    this.log = options.log ?? { info: () => {}, error: () => {} };
    // Keep "in a match" badges current.
    matches.onStatusChange((userIds) => {
      const slugs = new Set(userIds.map((u) => this.lobbyByUser.get(u)).filter(Boolean));
      for (const slug of slugs) this.broadcastState(this.bySlug.get(slug!)!);
    });
  }

  /** Called whenever a player leaves a lobby (e.g. to cancel their pending challenges). */
  onLeave(listener: (userId: string, slug: string) => void): () => void {
    this.leaveListeners.add(listener);
    return () => this.leaveListeners.delete(listener);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /** Re-opens every lobby still marked open in the DB (empty, with the close grace timer). */
  async loadOnBoot(): Promise<number> {
    const rows = await this.db
      .select({
        id: lobbies.id,
        slug: lobbies.slug,
        defaultHearts: lobbies.defaultHearts,
        maxPlayers: lobbies.maxPlayers,
        hostId: users.id,
        hostName: users.username,
        hostAvatar: users.avatar,
      })
      .from(lobbies)
      .innerJoin(users, eq(users.id, lobbies.hostId))
      .where(eq(lobbies.status, 'open'));
    for (const r of rows) {
      const lobby: LiveLobby = {
        id: r.id,
        slug: r.slug,
        host: { id: r.hostId, username: r.hostName, avatar: r.hostAvatar },
        defaultHearts: r.defaultHearts,
        maxPlayers: r.maxPlayers,
        members: new Map(),
        emptyTimer: null,
      };
      this.bySlug.set(r.slug, lobby);
      this.scheduleClose(lobby);
    }
    return rows.length;
  }

  shutdown(): void {
    for (const l of this.bySlug.values()) if (l.emptyTimer) clearTimeout(l.emptyTimer);
    if (this.directoryTimer) clearTimeout(this.directoryTimer);
  }

  // ── Queries ────────────────────────────────────────────────────────────

  stats(): { open: number; players: number } {
    return { open: this.bySlug.size, players: this.lobbyByUser.size };
  }

  lobbyOf(userId: string): string | null {
    return this.lobbyByUser.get(userId) ?? null;
  }

  idOf(slug: string): string | null {
    return this.bySlug.get(slug)?.id ?? null;
  }

  memberOf(slug: string, userId: string): PublicPlayer | null {
    return this.bySlug.get(slug)?.members.get(userId) ?? null;
  }

  defaultHeartsOf(slug: string): number {
    return this.bySlug.get(slug)?.defaultHearts ?? HEARTS_DEFAULT;
  }

  summary(slug: string): LobbySummary | null {
    const l = this.bySlug.get(slug);
    return l ? this.toSummary(l) : null;
  }

  /** Open lobbies with at least one player, fullest first. */
  directory(): LobbySummary[] {
    return [...this.bySlug.values()]
      .filter((l) => l.members.size > 0)
      .map((l) => this.toSummary(l))
      .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
  }

  // ── Commands ───────────────────────────────────────────────────────────

  /** Creates a lobby hosted by `host`. If they already host an open one, returns that instead. */
  async create(host: PublicPlayer, defaultHearts: number = HEARTS_DEFAULT): Promise<string> {
    for (const l of this.bySlug.values()) if (l.host.id === host.id) return l.slug;

    for (let attempt = 0; attempt < 5; attempt++) {
      const slug = newSlug();
      try {
        const [row] = await this.db
          .insert(lobbies)
          .values({ slug, hostId: host.id, defaultHearts, maxPlayers: LOBBY_MAX_PLAYERS })
          .returning({ id: lobbies.id });
        const lobby: LiveLobby = {
          id: row!.id,
          slug,
          host,
          defaultHearts,
          maxPlayers: LOBBY_MAX_PLAYERS,
          members: new Map(),
          emptyTimer: null,
        };
        this.bySlug.set(slug, lobby);
        this.scheduleClose(lobby); // closes if the host never shows up
        this.log.info({ slug, hostId: host.id }, 'lobby created');
        return slug;
      } catch (err) {
        if (pgErrorCode(err) !== PG_UNIQUE_VIOLATION) throw err;
      }
    }
    throw new AppError('INTERNAL', 'Could not create a lobby, try again.');
  }

  join(player: PublicPlayer, slug: string): void {
    const lobby = this.bySlug.get(slug);
    if (!lobby) throw new AppError('NOT_FOUND', 'This lobby does not exist or has closed.');
    if (lobby.members.has(player.id)) {
      this.sendState(lobby, player.id);
      return;
    }
    if (lobby.members.size >= lobby.maxPlayers) {
      throw new AppError('LOBBY_FULL', `This lobby is full (${lobby.maxPlayers} players).`);
    }

    const previous = this.lobbyByUser.get(player.id);
    if (previous) this.leave(player.id);

    lobby.members.set(player.id, player);
    this.lobbyByUser.set(player.id, slug);
    if (lobby.emptyTimer) {
      clearTimeout(lobby.emptyTimer);
      lobby.emptyTimer = null;
    }
    this.broadcastState(lobby);
    this.scheduleDirectory();
  }

  leave(userId: string, notify = true): void {
    const slug = this.lobbyByUser.get(userId);
    if (!slug) return;
    const lobby = this.bySlug.get(slug)!;
    lobby.members.delete(userId);
    this.lobbyByUser.delete(userId);
    if (notify) this.outbox.send(userId, { t: 'lobby:left', d: { slug, reason: 'left' } });
    for (const l of this.leaveListeners) l(userId, slug);

    if (lobby.members.size === 0) {
      this.scheduleClose(lobby);
    } else {
      if (lobby.host.id === userId) void this.transferHost(lobby);
      this.broadcastState(lobby);
    }
    this.scheduleDirectory();
  }

  /** Socket closed: leave the lobby silently and stop browsing the directory. */
  disconnect(userId: string): void {
    this.leave(userId, false);
    this.directorySubscribers.delete(userId);
  }

  subscribeDirectory(userId: string): void {
    this.directorySubscribers.add(userId);
    this.outbox.send(userId, { t: 'lobbies:directory', d: { lobbies: this.directory() } });
  }

  unsubscribeDirectory(userId: string): void {
    this.directorySubscribers.delete(userId);
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private async transferHost(lobby: LiveLobby): Promise<void> {
    const next = lobby.members.values().next().value as PublicPlayer | undefined;
    if (!next) return;
    lobby.host = next; // in memory immediately, so the broadcast that follows shows it
    try {
      await this.db.update(lobbies).set({ hostId: next.id }).where(eq(lobbies.id, lobby.id));
    } catch (err) {
      this.log.error({ err, slug: lobby.slug }, 'failed to persist host transfer');
    }
  }

  private scheduleClose(lobby: LiveLobby) {
    if (lobby.emptyTimer) clearTimeout(lobby.emptyTimer);
    lobby.emptyTimer = setTimeout(() => void this.close(lobby), this.emptyCloseMs);
    lobby.emptyTimer.unref?.();
  }

  private async close(lobby: LiveLobby): Promise<void> {
    lobby.emptyTimer = null;
    if (lobby.members.size > 0 || this.bySlug.get(lobby.slug) !== lobby) return;
    this.bySlug.delete(lobby.slug);
    this.scheduleDirectory();
    try {
      await this.db.update(lobbies).set({ status: 'closed' }).where(eq(lobbies.id, lobby.id));
      this.log.info({ slug: lobby.slug }, 'lobby closed (empty)');
    } catch (err) {
      this.log.error({ err, slug: lobby.slug }, 'failed to close lobby');
    }
  }

  private stateOf(lobby: LiveLobby) {
    const players: LobbyPlayer[] = [...lobby.members.values()].map((p) => ({
      ...p,
      inMatch: this.matches.isInMatch(p.id),
    }));
    return {
      t: 'lobby:state' as const,
      d: {
        slug: lobby.slug,
        hostId: lobby.host.id,
        defaultHearts: lobby.defaultHearts,
        maxPlayers: lobby.maxPlayers,
        players,
      },
    };
  }

  private sendState(lobby: LiveLobby, userId: string) {
    this.outbox.send(userId, this.stateOf(lobby));
  }

  private broadcastState(lobby: LiveLobby) {
    const state = this.stateOf(lobby);
    for (const userId of lobby.members.keys()) this.outbox.send(userId, state);
  }

  private toSummary(l: LiveLobby): LobbySummary {
    return {
      slug: l.slug,
      host: l.host,
      count: l.members.size,
      max: l.maxPlayers,
      defaultHearts: l.defaultHearts,
    };
  }

  private scheduleDirectory(): void {
    if (this.directoryTimer || this.directorySubscribers.size === 0) return;
    this.directoryTimer = setTimeout(() => {
      this.directoryTimer = null;
      const message = { t: 'lobbies:directory' as const, d: { lobbies: this.directory() } };
      for (const u of this.directorySubscribers) this.outbox.send(u, message);
    }, this.throttleMs);
  }
}
