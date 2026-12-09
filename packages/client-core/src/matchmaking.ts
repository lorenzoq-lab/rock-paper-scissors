/** Matchmaking pools: live counts, current queue, join/leave intents. */
import {
  QUEUE_POOLS_CENTS,
  type ErrorCode,
  type QueuePoolCents,
  type ServerMessage,
} from '@jnp/shared';
import type { Connection } from './connection';
import { createStore, type Store } from './store';

export interface MatchmakingState {
  counts: Record<QueuePoolCents, number>;
  /** Pool you are queued in, or null. */
  pool: QueuePoolCents | null;
  /** A join request is in flight. */
  pending: boolean;
  error: { code: ErrorCode; message: string } | null;
}

export const QUEUE_RID = 'queue';

const zeroCounts = () =>
  Object.fromEntries(QUEUE_POOLS_CENTS.map((p) => [p, 0])) as Record<QueuePoolCents, number>;

export function reduceMatchmaking(state: MatchmakingState, msg: ServerMessage): MatchmakingState {
  switch (msg.t) {
    case 'session:state':
      return { ...state, pool: msg.d.queuePool, pending: false };
    case 'queue:counts': {
      const counts = zeroCounts();
      for (const p of QUEUE_POOLS_CENTS) counts[p] = msg.d.counts[String(p)] ?? 0;
      return { ...state, counts };
    }
    case 'queue:joined':
      return { ...state, pool: msg.d.pool, pending: false, error: null };
    case 'queue:left':
      return state.pool === msg.d.pool ? { ...state, pool: null, pending: false } : state;
    case 'match:found':
      return { ...state, pool: null, pending: false, error: null };
    case 'error':
      // Our own join failed (rid), or the server dropped us at pairing time (no rid).
      if (msg.rid === QUEUE_RID || (!msg.rid && msg.d.code === 'INSUFFICIENT_FUNDS')) {
        return { ...state, pending: false, error: { code: msg.d.code, message: msg.d.message } };
      }
      return state;
    default:
      return state;
  }
}

export interface MatchmakingController {
  store: Store<MatchmakingState>;
  intents: { join(pool: QueuePoolCents): void; leave(): void; clearError(): void };
  handle(message: ServerMessage): void;
}

export function createMatchmaking(connection: Connection): MatchmakingController {
  const store = createStore<MatchmakingState>({
    counts: zeroCounts(),
    pool: null,
    pending: false,
    error: null,
  });
  const notConnected = { code: 'INTERNAL' as const, message: 'Not connected.' };

  return {
    store,
    handle: (m) => store.set((s) => reduceMatchmaking(s, m)),
    intents: {
      join(pool) {
        const ok = connection.send({ t: 'queue:join', rid: QUEUE_RID, d: { pool } });
        store.set((s) =>
          ok ? { ...s, pending: true, error: null } : { ...s, error: notConnected },
        );
      },
      leave() {
        connection.send({ t: 'queue:leave', rid: QUEUE_RID, d: {} });
      },
      clearError() {
        store.set((s) => (s.error ? { ...s, error: null } : s));
      },
    },
  };
}
