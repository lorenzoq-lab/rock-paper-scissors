/** HTTP API request/response schemas, shared by server (validation) and client (typing). */
import { z } from 'zod';
import { PASSWORD_MAX, USERNAME_MAX } from './constants';
import { lobbySummarySchema } from './protocol';
import {
  avatarSchema,
  centsSchema,
  errorCodeSchema,
  heartsSchema,
  lobbySlugSchema,
  passwordSchema,
  publicPlayerSchema,
  usernameSchema,
} from './schemas';

export const API = {
  health: '/api/health',
  signup: '/api/auth/signup',
  login: '/api/auth/login',
  logout: '/api/auth/logout',
  me: '/api/me',
  lobbies: '/api/lobbies',
  lobby: (slug: string) => `/api/lobbies/${encodeURIComponent(slug)}`,
} as const;

export const SESSION_COOKIE = 'jnp_session';

export const signupRequestSchema = z.strictObject({
  username: usernameSchema,
  password: passwordSchema,
  avatar: avatarSchema,
});
export type SignupRequest = z.infer<typeof signupRequestSchema>;

/** Login is lenient on format (any stored username must be able to log in). */
export const loginRequestSchema = z.strictObject({
  username: z.string().min(1).max(USERNAME_MAX),
  password: z.string().min(1).max(PASSWORD_MAX),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const updateProfileRequestSchema = z.strictObject({
  avatar: avatarSchema,
});
export type UpdateProfileRequest = z.infer<typeof updateProfileRequestSchema>;

/** The signed-in user's own view: public profile + private balance. */
export const meResponseSchema = z.object({
  user: publicPlayerSchema,
  balanceCents: centsSchema,
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const createLobbyRequestSchema = z.strictObject({
  /** Hearts pre-selected for challenges in this lobby (the challenger can still pick 3–5). */
  defaultHearts: heartsSchema.optional(),
});
export type CreateLobbyRequest = z.infer<typeof createLobbyRequestSchema>;

export const createLobbyResponseSchema = z.object({ slug: lobbySlugSchema });
export type CreateLobbyResponse = z.infer<typeof createLobbyResponseSchema>;

export const lobbyDirectoryResponseSchema = z.object({ lobbies: z.array(lobbySummarySchema) });

export const apiErrorSchema = z.object({
  error: z.object({ code: errorCodeSchema, message: z.string() }),
});
export type ApiErrorBody = z.infer<typeof apiErrorSchema>;
