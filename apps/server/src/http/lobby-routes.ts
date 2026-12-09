import { API, createLobbyRequestSchema, lobbySlugSchema } from '@jnp/shared';
import type { FastifyInstance } from 'fastify';
import type { LobbyService } from '../services/lobby';
import { AppError, parseInput } from './errors';
import { requireUser } from './session';

export async function lobbyRoutes(app: FastifyInstance, { lobbies }: { lobbies: LobbyService }) {
  /** Create a lobby (or get the one you already host). */
  app.post(
    API.lobbies,
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = requireUser(request);
      const body = parseInput(createLobbyRequestSchema, request.body);
      const slug = await lobbies.create(user, body.defaultHearts);
      return reply.status(201).send({ slug });
    },
  );

  /** Lobby directory (initial load; live updates come over the WebSocket). */
  app.get(API.lobbies, async () => ({ lobbies: lobbies.directory() }));

  /** One lobby, for the shareable link page (404 if it closed). */
  app.get('/api/lobbies/:slug', async (request) => {
    const slug = parseInput(lobbySlugSchema, (request.params as { slug?: string }).slug);
    const summary = lobbies.summary(slug);
    if (!summary) throw new AppError('NOT_FOUND', 'This lobby does not exist or has closed.');
    return summary;
  });
}
