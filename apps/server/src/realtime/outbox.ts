import type { ServerMessage } from '@jnp/shared';

/**
 * How services talk to clients. Services never touch sockets; the WebSocket gateway
 * implements this, and tests use a recording fake. With multiple nodes (later), a
 * Redis-backed implementation routes to whichever node holds the user's socket.
 */
export interface Outbox {
  /** Delivers to the user's live socket, if any. Dropped if the user is offline. */
  send(userId: string, message: ServerMessage): void;
  /** Delivers to every connected user. */
  broadcast(message: ServerMessage): void;
}
