import {
  API,
  loginRequestSchema,
  SESSION_COOKIE,
  signupRequestSchema,
  updateProfileRequestSchema,
} from '@rps/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SessionService } from '../auth/sessions';
import type { Config } from '../config';
import type { AccountService } from '../services/accounts';
import { parseInput } from './errors';
import { requireUser } from './session';

export interface AuthRouteDeps {
  config: Config;
  sessions: SessionService;
  accounts: AccountService;
  /** Called after a logout (e.g. to close the user's WebSocket). */
  onLogout?: (userId: string) => void;
}

export async function authRoutes(
  app: FastifyInstance,
  { config, sessions, accounts, onLogout }: AuthRouteDeps,
) {
  const cookieOptions = {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.isProd,
    path: '/',
  };

  const startSession = async (reply: FastifyReply, userId: string) => {
    const { token, expiresAt } = await sessions.create(userId);
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, expires: expiresAt });
  };

  const authRateLimit = {
    rateLimit: { max: config.authRateLimitPerMin, timeWindow: '1 minute' },
  };

  app.post(API.signup, { config: authRateLimit }, async (request, reply) => {
    const body = parseInput(signupRequestSchema, request.body);
    const me = await accounts.signup(body);
    await startSession(reply, me.user.id);
    return reply.status(201).send(me);
  });

  app.post(API.login, { config: authRateLimit }, async (request, reply) => {
    const body = parseInput(loginRequestSchema, request.body);
    const userId = await accounts.verifyCredentials(body.username, body.password);
    await sessions.revoke(request.cookies[SESSION_COOKIE]); // no session fixation
    await startSession(reply, userId);
    return accounts.getMe(userId);
  });

  app.post(API.logout, async (request, reply) => {
    await sessions.revoke(request.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, cookieOptions);
    if (request.user) onLogout?.(request.user.id);
    return reply.status(204).send();
  });

  app.get(API.me, async (request) => accounts.getMe(requireUser(request).id));

  app.patch(API.me, async (request) => {
    const user = requireUser(request);
    const body = parseInput(updateProfileRequestSchema, request.body);
    return accounts.updateAvatar(user.id, body.avatar);
  });
}
