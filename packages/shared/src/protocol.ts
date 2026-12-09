/**
 * WebSocket protocol (context.md §6).
 *
 * Envelope: { t: "<type>", rid?: "<request id>", d: { ...payload } }
 *  - Client → server messages are *intents* only. The server validates every one.
 *  - Server → client messages carry authoritative state and events.
 *  - Replies echo the request's `rid`; failures are `{ t: "error", rid, d: { code, message } }`.
 */
import { z } from 'zod';
import {
  cardSchema,
  centsSchema,
  challengeWagerSchema,
  errorCodeSchema,
  heartsSchema,
  idSchema,
  lobbySlugSchema,
  mineAndTheirsSchema,
  publicPlayerSchema,
  queuePoolSchema,
  sideSchema,
} from './schemas';

const ridSchema = z.string().min(1).max(64);

/** Builds `{ t, rid?, d }` for one message type. Unknown keys are rejected. */
const message = <T extends string, D extends z.ZodRawShape>(t: T, d: D) =>
  z.strictObject({ t: z.literal(t), rid: ridSchema.optional(), d: z.strictObject(d) });

// ═══════════════════════════ Client → Server ═══════════════════════════

export const clientMessageSchema = z.discriminatedUnion('t', [
  message('ping', { clientTs: z.number() }),

  message('queue:join', { pool: queuePoolSchema }),
  message('queue:leave', {}),

  message('lobby:join', { slug: lobbySlugSchema }),
  message('lobby:leave', {}),
  message('lobbies:subscribe', {}),
  message('lobbies:unsubscribe', {}),

  message('challenge:send', {
    toUserId: idSchema,
    wagerCents: challengeWagerSchema,
    hearts: heartsSchema.optional(),
  }),
  message('challenge:respond', { challengeId: idSchema, accept: z.boolean() }),
  message('challenge:cancel', { challengeId: idSchema }),

  message('match:pick', {
    matchId: idSchema,
    round: z.number().int().positive(),
    card: cardSchema,
  }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ClientMessageType = ClientMessage['t'];
export type ClientMessageOf<T extends ClientMessageType> = Extract<ClientMessage, { t: T }>;

// ═══════════════════════════ Server → Client ═══════════════════════════

export const lobbySummarySchema = z.object({
  slug: lobbySlugSchema,
  host: publicPlayerSchema,
  count: z.number().int().nonnegative(),
  max: z.number().int().positive(),
  defaultHearts: heartsSchema,
});
export type LobbySummary = z.infer<typeof lobbySummarySchema>;

export const lobbyPlayerSchema = publicPlayerSchema.extend({
  /** Currently playing a match (can't be challenged). */
  inMatch: z.boolean(),
});
export type LobbyPlayer = z.infer<typeof lobbyPlayerSchema>;

const activeMatchSnapshotSchema = z.object({
  matchId: idSchema,
  opponent: publicPlayerSchema,
  wagerCents: centsSchema,
  potCents: centsSchema,
  round: z.number().int().nonnegative(),
  /** Hearts each player started with. */
  heartsMax: heartsSchema,
  hearts: mineAndTheirsSchema(z.number().int().nonnegative()),
  opensAtServerTs: z.number().nullable(),
  deadlineServerTs: z.number().nullable(),
  myPickLocked: z.boolean(),
  oppPickLocked: z.boolean(),
});

const challengeOutcomeSchema = z.enum([
  'accepted',
  'declined',
  'expired',
  'cancelled',
  'insufficient_funds',
]);

const matchEndReasonSchema = z.enum(['hearts', 'forfeit_afk', 'void_crash']);

export const serverMessageSchema = z.discriminatedUnion('t', [
  message('error', { code: errorCodeSchema, message: z.string() }),
  message('pong', { clientTs: z.number(), serverTs: z.number() }),

  /** Full snapshot sent on every (re)connect so the client can rehydrate. */
  message('session:state', {
    user: publicPlayerSchema,
    balanceCents: centsSchema,
    queuePool: queuePoolSchema.nullable(),
    lobbySlug: lobbySlugSchema.nullable(),
    activeMatch: activeMatchSnapshotSchema.nullable(),
  }),
  message('wallet:balance', { balanceCents: centsSchema }),

  message('queue:counts', { counts: z.record(z.string(), z.number().int().nonnegative()) }),
  message('queue:joined', { pool: queuePoolSchema }),
  message('queue:left', { pool: queuePoolSchema }),

  message('lobbies:directory', { lobbies: z.array(lobbySummarySchema) }),
  /** Full lobby state, re-sent to every member on any change (≤ 8 players, so it's tiny). */
  message('lobby:state', {
    slug: lobbySlugSchema,
    hostId: idSchema,
    defaultHearts: heartsSchema,
    maxPlayers: z.number().int().positive(),
    players: z.array(lobbyPlayerSchema),
  }),
  /** You are no longer in this lobby. */
  message('lobby:left', { slug: lobbySlugSchema, reason: z.enum(['left', 'closed']) }),

  /** Confirms your challenge was delivered (you are now waiting for an answer). */
  message('challenge:sent', {
    challengeId: idSchema,
    to: publicPlayerSchema,
    wagerCents: centsSchema,
    hearts: heartsSchema,
    expiresAt: z.number(),
  }),
  message('challenge:received', {
    challengeId: idSchema,
    from: publicPlayerSchema,
    wagerCents: centsSchema,
    hearts: heartsSchema,
    expiresAt: z.number(),
  }),
  message('challenge:resolved', { challengeId: idSchema, outcome: challengeOutcomeSchema }),

  message('match:found', {
    matchId: idSchema,
    opponent: publicPlayerSchema,
    wagerCents: centsSchema,
    potCents: centsSchema,
    hearts: heartsSchema,
    seat: z.union([z.literal(1), z.literal(2)]),
  }),
  message('match:round_start', {
    matchId: idSchema,
    round: z.number().int().positive(),
    /** Picks are accepted from here. Before it, clients show the previous reveal / intro. */
    opensAtServerTs: z.number(),
    deadlineServerTs: z.number(),
    hearts: mineAndTheirsSchema(z.number().int().nonnegative()),
  }),
  message('match:pick_ack', { matchId: idSchema, round: z.number().int().positive() }),
  message('match:opponent_locked', { matchId: idSchema, round: z.number().int().positive() }),
  message('match:round_result', {
    matchId: idSchema,
    round: z.number().int().positive(),
    cards: mineAndTheirsSchema(cardSchema),
    /** True when the server picked a random card because that player timed out. */
    autoPicked: mineAndTheirsSchema(z.boolean()),
    loser: sideSchema.nullable(),
    hearts: mineAndTheirsSchema(z.number().int().nonnegative()),
  }),
  message('match:end', {
    matchId: idSchema,
    winner: sideSchema.nullable(),
    reason: matchEndReasonSchema,
    payoutCents: centsSchema,
    balanceCents: centsSchema,
  }),
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ServerMessageType = ServerMessage['t'];
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { t: T }>;

// ═══════════════════════════ Parsing helpers ═══════════════════════════

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseRaw<T>(schema: z.ZodType<T>, raw: string): ParseResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
  const result = schema.safeParse(json);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: z.prettifyError(result.error) };
}

/** Server side: parse and validate an untrusted inbound frame. */
export const parseClientMessage = (raw: string) => parseRaw(clientMessageSchema, raw);

/** Client side: parse and validate a frame from the server. */
export const parseServerMessage = (raw: string) => parseRaw(serverMessageSchema, raw);
