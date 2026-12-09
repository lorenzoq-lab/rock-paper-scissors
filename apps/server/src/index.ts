import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb } from './db/client';

const config = loadConfig();
const database = createDb(config.databaseUrl, config.database);

// PGlite (dev without Docker) migrates itself on boot. Real Postgres is migrated explicitly
// with `pnpm db:migrate`, so schema changes in production are a deliberate step.
if (database.driver === 'pglite') await database.migrate();

const app = await buildApp(config, { db: database.db, matchConfig: config.matchTiming });

// Any match still "active" in the DB was interrupted by a crash or restart. Before accepting
// connections: settle it if its outcome was recorded, otherwise void it and refund both stakes.
const recovered = await app.services.matches.recoverOnBoot();
if (recovered > 0) app.log.warn({ recovered }, 'recovered interrupted matches');

// Lobbies still open in the DB come back (empty, closing after a grace period if nobody joins).
await app.services.lobbies.loadOnBoot();

// Ledger audit (now + every 5 min) and expired-session purge (hourly).
app.services.maintenance.start();

/**
 * Graceful shutdown (deploys send SIGTERM):
 *  1. /api/ready → 503 so the load balancer stops sending new players here.
 *  2. Refuse new matches; empty the queues (no money is held while queued).
 *  3. Wait up to SHUTDOWN_GRACE_MS for live matches to finish normally.
 *  4. Close. Anything still live is settled/refunded by recovery on the next boot.
 * A second signal skips the wait.
 */
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) {
    app.log.warn({ signal }, 'second signal — exiting now');
    process.exit(1);
  }
  shuttingDown = true;
  const { matches, matchmaking } = app.services;
  matches.startDraining();
  matchmaking.drain();
  app.log.info({ signal, live: matches.activeCount, graceMs: config.shutdownGraceMs }, 'draining');

  const left = await matches.waitForIdle(config.shutdownGraceMs);
  if (left > 0) app.log.warn({ left }, 'grace period over; recovery will settle remaining matches');

  await app.close();
  await database.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: config.host, port: config.port });
  app.readiness.ready = true;
  app.log.info({ db: database.driver, serveWeb: config.serveWeb }, 'ready');
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
