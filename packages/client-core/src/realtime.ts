/**
 * Wires the connection to every store. The app creates ONE of these; the UI reads stores,
 * calls intents and listens to cues — it never sees a raw socket or message.
 *
 * The socket follows the session: it connects when you log in and closes when you log out.
 */
import { createChallengeController, type ChallengeController } from './challenges';
import { createConnection, type Connection, type ConnectionOptions } from './connection';
import { createLobbyController, type LobbyController } from './lobby';
import { createMatchController, type MatchController } from './match';
import { createMatchmaking, type MatchmakingController } from './matchmaking';
import type { SessionController } from './session';

export interface Realtime {
  connection: Connection;
  matchmaking: MatchmakingController;
  match: MatchController;
  lobby: LobbyController;
  challenges: ChallengeController;
  /** Stop following the session and close the socket. */
  dispose(): void;
}

export function createRealtime(session: SessionController, options: ConnectionOptions): Realtime {
  const connection = createConnection(options);
  const matchmaking = createMatchmaking(connection);
  const match = createMatchController(connection);
  const lobby = createLobbyController(connection);
  const challenges = createChallengeController(connection);

  const offMessage = connection.onMessage((message) => {
    switch (message.t) {
      case 'session:state':
        session.intents.applyServerState(message.d.user, message.d.balanceCents);
        break;
      case 'wallet:balance':
        session.intents.applyBalance(message.d.balanceCents);
        break;
    }
    matchmaking.handle(message);
    match.handle(message);
    lobby.handle(message);
    challenges.handle(message);
  });

  const follow = () => {
    if (session.store.get().status === 'authenticated') connection.connect();
    else connection.disconnect();
  };
  const offSession = session.store.subscribe((s, prev) => {
    if (s.status !== prev.status) follow();
  });
  follow();

  return {
    connection,
    matchmaking,
    match,
    lobby,
    challenges,
    dispose() {
      offMessage();
      offSession();
      connection.disconnect();
    },
  };
}
