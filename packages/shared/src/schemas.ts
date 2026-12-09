import { z } from 'zod';
import {
  AVATARS,
  CARDS,
  CHALLENGE_WAGER_MAX_CENTS,
  CHALLENGE_WAGER_MIN_CENTS,
  CHALLENGE_WAGER_STEP_CENTS,
  HEARTS_MAX,
  HEARTS_MIN,
  PASSWORD_MAX,
  PASSWORD_MIN,
  QUEUE_POOLS_CENTS,
  USERNAME_MAX,
  USERNAME_MIN,
  USERNAME_PATTERN,
} from './constants';
import { ERROR_CODES } from './errors';

/** Primitive schemas reused by HTTP and WebSocket messages. */

export const cardSchema = z.enum(CARDS);
export const avatarSchema = z.enum(AVATARS);
export const errorCodeSchema = z.enum(ERROR_CODES);

export const idSchema = z.uuid();
export const centsSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const queuePoolSchema = z.union(
  QUEUE_POOLS_CENTS.map((c) => z.literal(c)) as [
    z.ZodLiteral<500>,
    z.ZodLiteral<1000>,
    z.ZodLiteral<1500>,
  ],
);

export const heartsSchema = z.number().int().min(HEARTS_MIN).max(HEARTS_MAX);

export const challengeWagerSchema = z
  .number()
  .int()
  .min(CHALLENGE_WAGER_MIN_CENTS)
  .max(CHALLENGE_WAGER_MAX_CENTS)
  .multipleOf(CHALLENGE_WAGER_STEP_CENTS);

export const usernameSchema = z
  .string()
  .min(USERNAME_MIN)
  .max(USERNAME_MAX)
  .regex(USERNAME_PATTERN, 'Letters, numbers and underscores only');

export const passwordSchema = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX);

export const lobbySlugSchema = z
  .string()
  .min(4)
  .max(32)
  .regex(/^[a-z0-9-]+$/);

/** Public view of a player — never includes balance or private fields. */
export const publicPlayerSchema = z.object({
  id: idSchema,
  username: usernameSchema,
  avatar: avatarSchema,
});
export type PublicPlayer = z.infer<typeof publicPlayerSchema>;

/** Which side of the match, from the receiving player's point of view. */
export const sideSchema = z.enum(['me', 'opp']);
export type Side = z.infer<typeof sideSchema>;

export const mineAndTheirsSchema = <T extends z.ZodType>(inner: T) =>
  z.object({ me: inner, opp: inner });
