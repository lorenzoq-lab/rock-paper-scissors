/**
 * Routes validated client intents to services, and builds the connect snapshot.
 * Keeps the gateway transport-only and the services socket-free.
 */
import type { ClientMessage } from '@jnp/shared';
import { AppError } from '../http/errors';
import type { AccountService } from '../services/accounts';
import type { ChallengeService } from '../services/challenge';
import type { LobbyService } from '../services/lobby';
import type { MatchService } from '../services/match';
import type { MatchmakingService } from '../services/matchmaking';
import type { ConnectionContext, GatewayHooks } from './gateway';

export interface RouterDeps {
  accounts: AccountService;
  matches: MatchService;
  matchmaking: MatchmakingService;
  lobbies: LobbyService;
  challenges: ChallengeService;
  now?: () => number;
}

export function createRealtimeHooks(deps: RouterDeps): GatewayHooks {
  const now = deps.now ?? Date.now;

  async function onConnect(ctx: ConnectionContext) {
    const me = await deps.accounts.getMe(ctx.user.id);
    ctx.reply({
      t: 'session:state',
      d: {
        user: me.user,
        balanceCents: me.balanceCents,
        queuePool: deps.matchmaking.poolOf(ctx.user.id),
        lobbySlug: deps.lobbies.lobbyOf(ctx.user.id),
        activeMatch: deps.matches.snapshotFor(ctx.user.id),
      },
    });
    ctx.reply({ t: 'queue:counts', d: { counts: deps.matchmaking.counts() } });
  }

  async function onMessage(ctx: ConnectionContext, message: ClientMessage) {
    const userId = ctx.user.id;
    switch (message.t) {
      case 'ping':
        ctx.reply({ t: 'pong', d: { clientTs: message.d.clientTs, serverTs: now() } });
        return;
      case 'queue:join':
        await deps.matchmaking.join(userId, message.d.pool);
        return;
      case 'queue:leave':
        deps.matchmaking.leave(userId);
        return;
      case 'match:pick':
        deps.matches.pick(userId, message.d);
        return;
      case 'lobby:join':
        deps.lobbies.join(ctx.user, message.d.slug);
        return;
      case 'lobby:leave':
        deps.lobbies.leave(userId);
        return;
      case 'lobbies:subscribe':
        deps.lobbies.subscribeDirectory(userId);
        return;
      case 'lobbies:unsubscribe':
        deps.lobbies.unsubscribeDirectory(userId);
        return;
      case 'challenge:send':
        await deps.challenges.send(ctx.user, message.d);
        return;
      case 'challenge:respond':
        await deps.challenges.respond(userId, message.d);
        return;
      case 'challenge:cancel':
        deps.challenges.cancel(userId, message.d.challengeId);
        return;
      default: {
        const unreachable: never = message;
        throw new AppError('BAD_REQUEST', `Unknown message ${(unreachable as { t: string }).t}`);
      }
    }
  }

  return {
    onConnect,
    onMessage,
    onDisconnect: (userId) => {
      deps.matchmaking.disconnect(userId);
      deps.lobbies.disconnect(userId); // also cancels their pending challenge
    },
  };
}
