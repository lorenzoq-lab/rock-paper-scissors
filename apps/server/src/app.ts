import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { MatchConfig } from '@rps/game-core';
import { API, QUEUE_POOLS_CENTS } from '@rps/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { SessionService } from './auth/sessions';
import type { Config } from './config';
import type { Db } from './db/client';
import { authRoutes } from './http/auth-routes';
import { AppError, registerErrorHandler } from './http/errors';
import { lobbyRoutes } from './http/lobby-routes';
import { opsRoutes, type Readiness } from './http/ops-routes';
import { isAllowedOrigin } from './http/origin';
import { registerSession } from './http/session';
import { registerWebApp } from './http/web';
import { logAlerts } from './ops/alerts';
import { Maintenance } from './ops/maintenance';
import { Metrics, registerProcessMetrics } from './ops/metrics';
import { Gateway } from './realtime/gateway';
import type { Outbox } from './realtime/outbox';
import { createRealtimeHooks } from './realtime/router';
import { AccountService } from './services/accounts';
import { ChallengeService } from './services/challenge';
import { LobbyService } from './services/lobby';
import { MatchService } from './services/match';
import { MatchmakingService } from './services/matchmaking';
import { WalletService } from './services/wallet';

export interface AppDeps {
  db: Db;
  /** Round timing overrides (tests use short rounds). */
  matchConfig?: Partial<MatchConfig>;
  /** How long an empty lobby stays open (tests use a short value). */
  lobbyEmptyCloseMs?: number;
}

type Log = FastifyInstance['log'];

/** Wires services together. The Outbox (the WebSocket gateway) is injected, not imported. */
export function createServices(
  config: Config,
  db: Db,
  outbox: Outbox,
  log: Log,
  metrics: Metrics,
  options: Pick<AppDeps, 'matchConfig' | 'lobbyEmptyCloseMs'> = {},
) {
  const alerts = logAlerts(log.child({ svc: 'alerts' }));

  const moneyTxns = metrics.counter('rps_money_txns_total', 'Committed ledger transactions');
  // Structured audit log: one line per committed money txn (filter on channel=money_audit).
  const auditLog = log.child({ channel: 'money_audit' });
  const wallet = new WalletService(db, {
    audit: (record) => {
      auditLog.info(record, 'money txn');
      moneyTxns.inc(1, { kind: record.kind });
    },
  });
  const sessions = new SessionService(db, config.sessionTtlMs);

  const started = metrics.counter('rps_matches_started_total', 'Matches started');
  const settled = metrics.counter('rps_matches_settled_total', 'Matches settled');
  const roundResolve = metrics.histogram(
    'rps_round_resolve_ms',
    'Deciding pick/timeout → round result sent, incl. DB write (ms)',
  );
  const settle = metrics.histogram(
    'rps_settle_ms',
    'Match end → money settled + players told (ms)',
  );
  const matches = new MatchService(db, wallet, outbox, {
    ...(options.matchConfig && { config: options.matchConfig }),
    log: log.child({ svc: 'match' }),
    alerts,
    metrics: {
      matchStarted: (source) => started.inc(1, { source }),
      matchSettled: (reason) => settled.inc(1, { reason }),
      roundResolvedMs: (ms) => roundResolve.observe(ms),
      settleMs: (ms) => settle.observe(ms),
    },
  });

  // One commitment at a time: matchmaking asks the challenge service whether a player is busy.
  // (Late-bound because challenges depend on matchmaking too.)
  let challenges: ChallengeService | null = null;
  const matchmaking = new MatchmakingService(matches, wallet, outbox, {
    log: log.child({ svc: 'matchmaking' }),
    isBusy: (userId) => challenges?.hasPending(userId) ?? false,
  });
  const lobbies = new LobbyService(db, matches, outbox, {
    ...(options.lobbyEmptyCloseMs !== undefined && { emptyCloseMs: options.lobbyEmptyCloseMs }),
    log: log.child({ svc: 'lobby' }),
  });
  challenges = new ChallengeService(matches, matchmaking, lobbies, wallet, outbox, {
    log: log.child({ svc: 'challenge' }),
  });

  metrics.gauge('rps_matches_active', 'Matches in progress', () => matches.activeCount);
  metrics.gauge('rps_queue_players', 'Players waiting per pool', () => ({
    label: 'pool',
    values: Object.fromEntries(QUEUE_POOLS_CENTS.map((p) => [p, matchmaking.counts()[p] ?? 0])),
  }));
  metrics.gauge('rps_lobbies_open', 'Open lobbies', () => lobbies.stats().open);
  metrics.gauge('rps_lobby_players', 'Players in lobbies', () => lobbies.stats().players);

  return {
    alerts,
    wallet,
    sessions,
    accounts: new AccountService(db, wallet),
    matches,
    matchmaking,
    lobbies,
    challenges,
    maintenance: new Maintenance(db, sessions, alerts, { log: log.child({ svc: 'maintenance' }) }),
  };
}
export type Services = ReturnType<typeof createServices>;

declare module 'fastify' {
  interface FastifyInstance {
    services: Services;
    gateway: Gateway;
    metrics: Metrics;
    readiness: Readiness;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Builds the HTTP app + WebSocket gateway without listening, so tests can use `app.inject()`
 * (HTTP) or `app.listen({ port: 0 })` (WebSocket).
 * Before listening for real: run boot recovery, then set `app.readiness.ready = true`.
 */
export async function buildApp(config: Config, deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
    // Request bodies are small JSON (auth, profile). Keep the limit tight.
    bodyLimit: 16 * 1024,
    // Behind a load balancer: real client IP (rate limits) and protocol come from X-Forwarded-*.
    trustProxy: config.trustProxy,
  });

  registerErrorHandler(app, { spaFallback: config.serveWeb });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  const metrics = new Metrics();
  const stopProcessMetrics = registerProcessMetrics(metrics);
  const readiness: Readiness = { ready: false };

  const sessions = new SessionService(deps.db, config.sessionTtlMs);
  const gateway = new Gateway(
    config,
    sessions,
    (h) => app.parseCookie(h),
    app.log.child({ svc: 'ws' }),
  );
  const services = createServices(config, deps.db, gateway, app.log, metrics, deps);
  app.decorate('services', services);
  app.decorate('gateway', gateway);
  app.decorate('metrics', metrics);
  app.decorate('readiness', readiness);

  metrics.gauge('rps_ws_connections', 'Open WebSocket connections', () => gateway.connectedCount);
  const wsMessages = metrics.counter('rps_ws_messages_total', 'Client messages handled');
  const hooks = createRealtimeHooks(services);
  gateway.attach(app.server, {
    ...hooks,
    onMessage: (ctx, message) => {
      wsMessages.inc(1, { type: message.t });
      return hooks.onMessage(ctx, message);
    },
  });

  app.addHook('onClose', async () => {
    gateway.close();
    services.matchmaking.shutdown();
    services.matches.shutdown();
    services.lobbies.shutdown();
    services.challenges.shutdown();
    services.maintenance.stop();
    stopProcessMetrics();
  });

  // CSRF defence in depth (cookies are already SameSite=Lax): browsers always send Origin on
  // cross-site state-changing requests, so reject any that don't come from our web app.
  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (!isAllowedOrigin(request.headers.origin, config)) {
      throw new AppError('FORBIDDEN', 'Cross-origin request rejected.');
    }
  });

  registerSession(app, services.sessions);

  const startedAt = Date.now();
  app.get(API.health, async () => ({
    status: 'ok' as const,
    uptimeMs: Date.now() - startedAt,
  }));
  await app.register(opsRoutes, {
    config,
    db: deps.db,
    metrics,
    readiness,
    matches: services.matches,
  });

  await app.register(authRoutes, {
    config,
    sessions: services.sessions,
    accounts: services.accounts,
    onLogout: (userId) => {
      services.matchmaking.disconnect(userId);
      services.lobbies.disconnect(userId); // also cancels their pending challenge
      gateway.kick(userId);
    },
  });
  await app.register(lobbyRoutes, { lobbies: services.lobbies });

  if (config.serveWeb) await registerWebApp(app);

  return app;
}
