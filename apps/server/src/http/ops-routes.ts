/** Operational endpoints: readiness (for load balancers) and Prometheus metrics. */
import { timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config';
import type { Db } from '../db/client';
import type { Metrics } from '../ops/metrics';
import type { MatchService } from '../services/match';
import { AppError } from './errors';

export interface Readiness {
  /** Set once boot recovery has finished. */
  ready: boolean;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function opsRoutes(
  app: FastifyInstance,
  deps: { config: Config; db: Db; metrics: Metrics; readiness: Readiness; matches: MatchService },
) {
  /**
   * 200 only when this instance should receive NEW traffic: booted (recovery done), not
   * draining for a deploy, and the database answers.
   */
  app.get('/api/ready', async (_request, reply) => {
    if (!deps.readiness.ready) return reply.status(503).send({ status: 'starting' });
    if (deps.matches.isDraining) return reply.status(503).send({ status: 'draining' });
    try {
      await deps.db.execute(sql`select 1`);
    } catch {
      return reply.status(503).send({ status: 'database_unavailable' });
    }
    return { status: 'ready' };
  });

  /** Prometheus scrape. Token-protected; disabled in production unless METRICS_TOKEN is set. */
  app.get('/api/metrics', async (request, reply) => {
    const { metricsToken, isProd } = deps.config;
    if (metricsToken) {
      if (!tokenMatches(request.headers.authorization, metricsToken)) {
        throw new AppError('UNAUTHENTICATED', 'Metrics token required.');
      }
    } else if (isProd) {
      throw new AppError('NOT_FOUND', 'Not found.');
    }
    return reply.type('text/plain; version=0.0.4').send(deps.metrics.render());
  });
}
