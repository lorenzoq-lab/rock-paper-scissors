import type { ApiErrorBody, ErrorCode } from '@jnp/shared';
import type { FastifyError, FastifyInstance } from 'fastify';
import { z } from 'zod';

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  USERNAME_TAKEN: 409,
  ALREADY_COMMITTED: 409,
  LOBBY_FULL: 409,
  INVALID_STATE: 409,
  CHALLENGE_EXPIRED: 410,
  INSUFFICIENT_FUNDS: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

/** An expected, user-facing error. Anything else becomes a generic 500. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
  get status() {
    return STATUS[this.code];
  }
}

export const errorBody = (code: ErrorCode, message: string): ApiErrorBody => ({
  error: { code, message },
});

/** Validates untrusted input with a shared zod schema, throwing a 400 AppError on failure. */
export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input ?? {});
  if (!result.success) throw new AppError('BAD_REQUEST', z.prettifyError(result.error));
  return result.data;
}

export function registerErrorHandler(
  app: FastifyInstance,
  options: { spaFallback?: boolean } = {},
) {
  app.setErrorHandler((err: FastifyError | AppError, request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send(errorBody(err.code, err.message));
    }
    if (err.statusCode === 429) {
      return reply.status(429).send(errorBody('RATE_LIMITED', 'Too many requests, slow down.'));
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send(errorBody('BAD_REQUEST', err.message));
    }
    request.log.error({ err }, 'unhandled error');
    return reply.status(500).send(errorBody('INTERNAL', 'Something went wrong.'));
  });

  // One not-found handler (Fastify allows one per scope). When the server also serves the web
  // app, unknown non-API GETs (e.g. /lobby/abc123) get the SPA shell instead of a 404.
  app.setNotFoundHandler((request, reply) => {
    const isPage =
      options.spaFallback &&
      request.method === 'GET' &&
      !request.url.startsWith('/api/') &&
      request.url !== '/ws';
    if (isPage) return reply.header('cache-control', 'no-cache').sendFile('index.html');
    return reply.status(404).send(errorBody('NOT_FOUND', 'Not found.'));
  });
}
