/** App-wide session resolution: every request gets `request.user` (or null). */
import { SESSION_COOKIE } from '@jnp/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SessionService, SessionUser } from '../auth/sessions';
import { AppError } from './errors';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
  }
}

/** Registers the hook on the ROOT instance so every route plugin sees `request.user`. */
export function registerSession(app: FastifyInstance, sessions: SessionService) {
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    request.user = await sessions.resolve(request.cookies[SESSION_COOKIE]);
  });
}

export function requireUser(request: FastifyRequest): SessionUser {
  if (!request.user) throw new AppError('UNAUTHENTICATED', 'Please log in.');
  return request.user;
}
