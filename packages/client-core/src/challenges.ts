/** Lobby challenges: your one pending challenge (sent or received) and the last outcome. */
import type { ErrorCode, PublicPlayer, ServerMessage, ServerMessageOf } from '@jnp/shared';
import type { Connection } from './connection';
import { createStore, type Store } from './store';

export interface PendingChallenge {
  id: string;
  /** out: you sent it · in: you received it */
  direction: 'in' | 'out';
  other: PublicPlayer;
  wagerCents: number;
  hearts: number;
  expiresAt: number;
}

export type ChallengeOutcome = ServerMessageOf<'challenge:resolved'>['d']['outcome'];

export interface ChallengeNotice {
  outcome: Exclude<ChallengeOutcome, 'accepted'>;
  direction: 'in' | 'out';
  other: PublicPlayer;
}

export interface ChallengeStoreState {
  pending: PendingChallenge | null;
  /** Shown once after a challenge ends without a match (declined, expired, ...). */
  notice: ChallengeNotice | null;
  /** The last request we made that the server refused. */
  error: { code: ErrorCode; message: string } | null;
  /** A send/accept is in flight. */
  busy: boolean;
}

export const CHALLENGE_RID = 'challenge';

export const initialChallengeState: ChallengeStoreState = {
  pending: null,
  notice: null,
  error: null,
  busy: false,
};

export function reduceChallenges(
  state: ChallengeStoreState,
  msg: ServerMessage,
): ChallengeStoreState {
  switch (msg.t) {
    case 'challenge:sent':
    case 'challenge:received': {
      const d = msg.d;
      return {
        busy: false,
        error: null,
        notice: null,
        pending: {
          id: d.challengeId,
          direction: msg.t === 'challenge:sent' ? 'out' : 'in',
          other: msg.t === 'challenge:sent' ? msg.d.to : msg.d.from,
          wagerCents: d.wagerCents,
          hearts: d.hearts,
          expiresAt: d.expiresAt,
        },
      };
    }
    case 'challenge:resolved': {
      const p = state.pending;
      if (!p || p.id !== msg.d.challengeId) return { ...state, busy: false };
      const outcome = msg.d.outcome;
      return {
        busy: false,
        error: null,
        pending: null,
        notice: outcome === 'accepted' ? null : { outcome, direction: p.direction, other: p.other },
      };
    }
    case 'session:state':
      // The server drops pending challenges when a socket goes away.
      return state.pending ? { ...state, pending: null, busy: false } : state;
    case 'error':
      if (msg.rid !== CHALLENGE_RID) return state;
      return { ...state, busy: false, error: { code: msg.d.code, message: msg.d.message } };
    default:
      return state;
  }
}

export interface ChallengeController {
  store: Store<ChallengeStoreState>;
  intents: {
    send(toUserId: string, wagerCents: number, hearts: number): void;
    accept(): void;
    decline(): void;
    cancel(): void;
    clearNotice(): void;
  };
  handle(message: ServerMessage): void;
}

export function createChallengeController(connection: Connection): ChallengeController {
  const store = createStore<ChallengeStoreState>(initialChallengeState);
  const request = (ok: boolean) =>
    store.set((s) =>
      ok
        ? { ...s, busy: true, error: null }
        : { ...s, error: { code: 'INTERNAL', message: 'Not connected.' } },
    );
  const respond = (accept: boolean) => {
    const p = store.get().pending;
    if (!p || p.direction !== 'in') return;
    request(
      connection.send({
        t: 'challenge:respond',
        rid: CHALLENGE_RID,
        d: { challengeId: p.id, accept },
      }),
    );
  };

  return {
    store,
    handle: (m) => store.set((s) => reduceChallenges(s, m)),
    intents: {
      send(toUserId, wagerCents, hearts) {
        request(
          connection.send({
            t: 'challenge:send',
            rid: CHALLENGE_RID,
            d: { toUserId, wagerCents, hearts },
          }),
        );
      },
      accept: () => respond(true),
      decline: () => respond(false),
      cancel() {
        const p = store.get().pending;
        if (!p || p.direction !== 'out') return;
        connection.send({ t: 'challenge:cancel', rid: CHALLENGE_RID, d: { challengeId: p.id } });
      },
      clearNotice: () => store.set((s) => ({ ...s, notice: null, error: null })),
    },
  };
}
