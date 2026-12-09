/**
 * Client match state. A pure reducer folds server messages into `ClientMatch`; the
 * controller wraps it with intents (pickCard, dismiss) and emits presentation cues.
 *
 * The server is the authority: the only optimistic state is `myPick` (your own card,
 * shown instantly), which is reverted if the server rejects it.
 */
import type {
  Card,
  ErrorCode,
  PublicPlayer,
  ServerMessage,
  ServerMessageOf,
  Side,
} from '@rps/shared';
import type { Connection } from './connection';
import { createEmitter, type Emitter } from './emitter';
import { createStore, type Store } from './store';

export interface RoundReveal {
  round: number;
  cards: { me: Card; opp: Card };
  autoPicked: { me: boolean; opp: boolean };
  /** null = tie */
  loser: Side | null;
}

export interface MatchResult {
  winner: Side | null;
  reason: ServerMessageOf<'match:end'>['d']['reason'];
  payoutCents: number;
  balanceCents: number;
}

export interface ClientMatch {
  matchId: string;
  opponent: PublicPlayer;
  wagerCents: number;
  potCents: number;
  heartsMax: number;
  round: number;
  opensAt: number | null;
  deadline: number | null;
  hearts: { me: number; opp: number };
  /** Your card this round (optimistic until the server acks). */
  myPick: Card | null;
  myPickLocked: boolean;
  oppLocked: boolean;
  lastReveal: RoundReveal | null;
  result: MatchResult | null;
}

export interface MatchStoreState {
  current: ClientMatch | null;
  error: { code: ErrorCode; message: string } | null;
}

/** Presentation cues — for animations/sounds. State is always already up to date. */
export type MatchCues = {
  matchFound: { opponent: PublicPlayer; wagerCents: number };
  roundStarted: { round: number; opensAt: number; deadline: number };
  opponentLocked: { round: number };
  roundRevealed: RoundReveal & { hearts: { me: number; opp: number } };
  heartLost: { who: Side; heartsLeft: number };
  matchEnded: MatchResult;
};

export const PICK_RID_PREFIX = 'pick:';

/** Pure: applies one server message to the match state. */
export function reduceMatch(state: MatchStoreState, msg: ServerMessage): MatchStoreState {
  const cur = state.current;
  const same = (matchId: string) => cur !== null && cur.matchId === matchId;

  switch (msg.t) {
    case 'session:state': {
      const s = msg.d.activeMatch;
      if (!s) {
        if (!cur || cur.result) return state; // nothing live, or a finished match on screen
        // We were mid-match but the server has no live match for us: it restarted and its
        // crash recovery settled the match (refund, or payout if the outcome was decided).
        // Show that instead of silently dropping the battle screen.
        return {
          ...state,
          current: {
            ...cur,
            result: {
              winner: null,
              reason: 'void_crash',
              payoutCents: 0,
              balanceCents: msg.d.balanceCents,
            },
          },
        };
      }
      const keep = cur && cur.matchId === s.matchId ? cur : null;
      return {
        error: null,
        current: {
          matchId: s.matchId,
          opponent: s.opponent,
          wagerCents: s.wagerCents,
          potCents: s.potCents,
          heartsMax: s.heartsMax,
          round: s.round,
          opensAt: s.opensAtServerTs,
          deadline: s.deadlineServerTs,
          hearts: s.hearts,
          myPick: s.myPickLocked ? (keep?.myPick ?? null) : null,
          myPickLocked: s.myPickLocked,
          oppLocked: s.oppPickLocked,
          lastReveal: keep?.lastReveal ?? null,
          result: null,
        },
      };
    }
    case 'match:found':
      return {
        error: null,
        current: {
          matchId: msg.d.matchId,
          opponent: msg.d.opponent,
          wagerCents: msg.d.wagerCents,
          potCents: msg.d.potCents,
          heartsMax: msg.d.hearts,
          round: 0,
          opensAt: null,
          deadline: null,
          hearts: { me: msg.d.hearts, opp: msg.d.hearts },
          myPick: null,
          myPickLocked: false,
          oppLocked: false,
          lastReveal: null,
          result: null,
        },
      };
    case 'match:round_start':
      if (!same(msg.d.matchId)) return state;
      return {
        ...state,
        current: {
          ...cur!,
          round: msg.d.round,
          opensAt: msg.d.opensAtServerTs,
          deadline: msg.d.deadlineServerTs,
          hearts: msg.d.hearts,
          myPick: null,
          myPickLocked: false,
          oppLocked: false,
        },
      };
    case 'match:pick_ack':
      if (!same(msg.d.matchId) || cur!.round !== msg.d.round) return state;
      return { ...state, current: { ...cur!, myPickLocked: true } };
    case 'match:opponent_locked':
      if (!same(msg.d.matchId) || cur!.round !== msg.d.round) return state;
      return { ...state, current: { ...cur!, oppLocked: true } };
    case 'match:round_result':
      if (!same(msg.d.matchId)) return state;
      return {
        ...state,
        current: {
          ...cur!,
          hearts: msg.d.hearts,
          lastReveal: {
            round: msg.d.round,
            cards: msg.d.cards,
            autoPicked: msg.d.autoPicked,
            loser: msg.d.loser,
          },
        },
      };
    case 'match:end':
      if (!same(msg.d.matchId)) return state;
      return {
        ...state,
        current: {
          ...cur!,
          result: {
            winner: msg.d.winner,
            reason: msg.d.reason,
            payoutCents: msg.d.payoutCents,
            balanceCents: msg.d.balanceCents,
          },
        },
      };
    case 'error':
      if (!msg.rid?.startsWith(PICK_RID_PREFIX) || !cur) return state;
      // Our pick was rejected: undo the optimistic card.
      return {
        error: { code: msg.d.code, message: msg.d.message },
        current: cur.myPickLocked ? cur : { ...cur, myPick: null },
      };
    default:
      return state;
  }
}

export interface MatchController {
  store: Store<MatchStoreState>;
  cues: Emitter<MatchCues>;
  intents: {
    pickCard(card: Card): boolean;
    /** Close the result screen after a match ends. */
    dismiss(): void;
  };
  handle(message: ServerMessage): void;
}

export function createMatchController(connection: Connection): MatchController {
  const store = createStore<MatchStoreState>({ current: null, error: null });
  const cues = createEmitter<MatchCues>();

  function emitCues(msg: ServerMessage, before: ClientMatch | null, after: ClientMatch | null) {
    if (!after) return;
    switch (msg.t) {
      case 'match:found':
        cues.emit('matchFound', { opponent: after.opponent, wagerCents: after.wagerCents });
        break;
      case 'match:round_start':
        cues.emit('roundStarted', {
          round: after.round,
          opensAt: after.opensAt!,
          deadline: after.deadline!,
        });
        break;
      case 'match:opponent_locked':
        if (!before?.oppLocked) cues.emit('opponentLocked', { round: after.round });
        break;
      case 'match:round_result': {
        const reveal = after.lastReveal!;
        cues.emit('roundRevealed', { ...reveal, hearts: after.hearts });
        if (reveal.loser) {
          cues.emit('heartLost', { who: reveal.loser, heartsLeft: after.hearts[reveal.loser] });
        }
        break;
      }
      case 'match:end':
        cues.emit('matchEnded', after.result!);
        break;
    }
  }

  return {
    store,
    cues,
    handle(message) {
      const before = store.get().current;
      store.set((s) => reduceMatch(s, message));
      emitCues(message, before, store.get().current);
    },
    intents: {
      pickCard(card) {
        const cur = store.get().current;
        if (!cur || cur.result || cur.myPick || cur.round === 0) return false;
        const sent = connection.send({
          t: 'match:pick',
          rid: `${PICK_RID_PREFIX}${cur.round}`,
          d: { matchId: cur.matchId, round: cur.round, card },
        });
        if (!sent) {
          store.set((s) => ({ ...s, error: { code: 'INTERNAL', message: 'Not connected.' } }));
          return false;
        }
        store.set({ error: null, current: { ...cur, myPick: card } });
        return true;
      },
      dismiss() {
        store.set((s) => (s.current?.result ? { current: null, error: null } : s));
      },
    },
  };
}
