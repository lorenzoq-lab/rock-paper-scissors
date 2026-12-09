/**
 * Lobby + lobby-directory state. Presence is tied to the socket on the server, so the store
 * remembers which lobby you WANT to be in (`desiredSlug`, from the URL) and re-joins after
 * every reconnect.
 */
import type {
  ErrorCode,
  LobbyPlayer,
  LobbySummary,
  ServerMessage,
  ServerMessageOf,
} from '@rps/shared';
import type { Connection } from './connection';
import { createStore, type Store } from './store';

export type CurrentLobby = ServerMessageOf<'lobby:state'>['d'];

export interface LobbyStoreState {
  desiredSlug: string | null;
  current: CurrentLobby | null;
  /** joining: request sent · joined: in the lobby · gone: closed / not found / full */
  status: 'idle' | 'joining' | 'joined' | 'gone';
  error: { code: ErrorCode; message: string } | null;
  directory: LobbySummary[];
}

export const LOBBY_RID = 'lobby';

export const initialLobbyState: LobbyStoreState = {
  desiredSlug: null,
  current: null,
  status: 'idle',
  error: null,
  directory: [],
};

export function reduceLobby(state: LobbyStoreState, msg: ServerMessage): LobbyStoreState {
  switch (msg.t) {
    case 'lobby:state':
      if (msg.d.slug !== state.desiredSlug) return state; // a lobby we've navigated away from
      return { ...state, current: msg.d, status: 'joined', error: null };
    case 'lobby:left':
      if (state.current?.slug !== msg.d.slug) return state;
      return { ...state, current: null, status: msg.d.reason === 'closed' ? 'gone' : 'idle' };
    case 'lobbies:directory':
      return { ...state, directory: msg.d.lobbies };
    case 'error':
      if (msg.rid !== LOBBY_RID) return state;
      return { ...state, status: 'gone', error: { code: msg.d.code, message: msg.d.message } };
    default:
      return state;
  }
}

export interface LobbyController {
  store: Store<LobbyStoreState>;
  intents: {
    /** Join (and keep re-joining after reconnects) the lobby at this slug. */
    enter(slug: string): void;
    /** Leave the lobby you're in (e.g. navigating away). */
    exit(): void;
    browse(): void;
    stopBrowsing(): void;
  };
  handle(message: ServerMessage): void;
}

export function createLobbyController(connection: Connection): LobbyController {
  const store = createStore<LobbyStoreState>(initialLobbyState);
  let browsing = false;

  const sendJoin = (slug: string) =>
    connection.send({ t: 'lobby:join', rid: LOBBY_RID, d: { slug } });

  return {
    store,
    handle(message) {
      store.set((s) => reduceLobby(s, message));
      // (Re)connected: the server forgot our presence with the old socket — restore it.
      if (message.t === 'session:state') {
        const { desiredSlug, status } = store.get();
        if (desiredSlug && status !== 'gone' && message.d.lobbySlug !== desiredSlug) {
          sendJoin(desiredSlug);
        }
        if (browsing) connection.send({ t: 'lobbies:subscribe', d: {} });
      }
    },
    intents: {
      enter(slug) {
        store.set((s) => ({
          ...s,
          desiredSlug: slug,
          current: s.current?.slug === slug ? s.current : null,
          status: s.current?.slug === slug ? 'joined' : 'joining',
          error: null,
        }));
        sendJoin(slug); // if offline, the session:state handler sends it on connect
      },
      exit() {
        const { desiredSlug } = store.get();
        if (desiredSlug) connection.send({ t: 'lobby:leave', d: {} });
        store.set((s) => ({ ...s, desiredSlug: null, current: null, status: 'idle', error: null }));
      },
      browse() {
        browsing = true;
        connection.send({ t: 'lobbies:subscribe', d: {} });
      },
      stopBrowsing() {
        browsing = false;
        connection.send({ t: 'lobbies:unsubscribe', d: {} });
      },
    },
  };
}

/** Lobby players with flags a renderer needs, from your point of view. */
export function selectLobbyPlayers(lobby: CurrentLobby, meId: string) {
  return lobby.players.map((p: LobbyPlayer) => ({
    ...p,
    isMe: p.id === meId,
    isHost: p.id === lobby.hostId,
  }));
}
