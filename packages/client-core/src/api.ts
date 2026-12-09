/**
 * Typed HTTP client. The UI never calls fetch itself — it uses intents, which use this.
 * Responses are validated with the shared schemas, so a server/client mismatch fails loudly.
 */
import {
  API,
  apiErrorSchema,
  createLobbyResponseSchema,
  lobbySummarySchema,
  meResponseSchema,
  type CreateLobbyRequest,
  type LobbySummary,
  type ErrorCode,
  type LoginRequest,
  type MeResponse,
  type SignupRequest,
  type UpdateProfileRequest,
} from '@rps/shared';

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface HealthStatus {
  status: 'ok';
  uptimeMs: number;
}

export interface Api {
  health(): Promise<HealthStatus>;
  signup(body: SignupRequest): Promise<MeResponse>;
  login(body: LoginRequest): Promise<MeResponse>;
  logout(): Promise<void>;
  /** Returns null when not logged in. */
  me(): Promise<MeResponse | null>;
  updateProfile(body: UpdateProfileRequest): Promise<MeResponse>;
  createLobby(body?: CreateLobbyRequest): Promise<{ slug: string }>;
  /** null when the lobby doesn't exist or has closed. */
  getLobby(slug: string): Promise<LobbySummary | null>;
}

export function createApi(baseUrl = '', fetchImpl: typeof fetch = (...a) => fetch(...a)): Api {
  async function request(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError('INTERNAL', 'Cannot reach the server.', 0);
    }
    if (res.status === 204) return undefined;
    const json: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const parsed = apiErrorSchema.safeParse(json);
      if (parsed.success) {
        throw new ApiError(parsed.data.error.code, parsed.data.error.message, res.status);
      }
      throw new ApiError('INTERNAL', `Unexpected server response (${res.status}).`, res.status);
    }
    return json;
  }

  const asMe = (json: unknown) => meResponseSchema.parse(json);

  return {
    health: async () => (await request('GET', API.health)) as HealthStatus,
    signup: async (body) => asMe(await request('POST', API.signup, body)),
    login: async (body) => asMe(await request('POST', API.login, body)),
    logout: async () => {
      await request('POST', API.logout);
    },
    me: async () => {
      try {
        return asMe(await request('GET', API.me));
      } catch (err) {
        if (err instanceof ApiError && err.code === 'UNAUTHENTICATED') return null;
        throw err;
      }
    },
    updateProfile: async (body) => asMe(await request('PATCH', API.me, body)),
    createLobby: async (body = {}) =>
      createLobbyResponseSchema.parse(await request('POST', API.lobbies, body)),
    getLobby: async (slug) => {
      try {
        return lobbySummarySchema.parse(await request('GET', API.lobby(slug)));
      } catch (err) {
        if (err instanceof ApiError && (err.code === 'NOT_FOUND' || err.code === 'BAD_REQUEST')) {
          return null;
        }
        throw err;
      }
    },
  };
}

/** Kept for the Phase 0 health check. */
export const getHealth = (baseUrl = '') => createApi(baseUrl).health();
