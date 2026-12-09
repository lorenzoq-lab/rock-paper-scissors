/** Error codes returned to clients over HTTP and WebSocket. */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'RATE_LIMITED',
  'INSUFFICIENT_FUNDS',
  /** User is already in a queue, has a pending challenge, or is in a match. */
  'ALREADY_COMMITTED',
  'LOBBY_FULL',
  'CHALLENGE_EXPIRED',
  'INVALID_STATE',
  'USERNAME_TAKEN',
  'INVALID_CREDENTIALS',
  'INTERNAL',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
