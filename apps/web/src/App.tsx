import { lazy, Suspense, useEffect } from 'react';
import { realtime, session } from './client';
import { LobbiesPanel } from './components/LobbiesPanel';
import { QueuePanel } from './components/QueuePanel';
import { useStore } from './hooks/useStore';
import { navigate, useRoute } from './router';
import { AuthScreen } from './screens/AuthScreen';
import { BattleScreen } from './screens/BattleScreen';
import { LobbyScreen } from './screens/LobbyScreen';
import { ProfileScreen } from './screens/ProfileScreen';

// Dev-only quick accounts. In production builds `import.meta.env.DEV` is `false`, so this
// dynamic import is removed and the code, styles and password never ship.
const DevAccounts = import.meta.env.DEV
  ? lazy(() => import('./dev/DevAccounts').then((m) => ({ default: m.DevAccounts })))
  : null;

export function App() {
  const { status } = useStore(session.store);
  const { current } = useStore(realtime.match.store);
  const connection = useStore(realtime.connection.store);
  const route = useRoute();
  const lobbySlug = route.name === 'lobby' ? route.slug : null;

  useEffect(() => {
    void session.intents.load();
  }, []);

  // Lobby presence follows the URL (not the screen): you stay in the lobby while the battle
  // screen covers it, and land back in it when the match ends.
  useEffect(() => {
    if (status !== 'authenticated') return;
    if (lobbySlug) realtime.lobby.intents.enter(lobbySlug);
    else realtime.lobby.intents.exit();
  }, [status, lobbySlug]);

  return (
    <main className="shell">
      <h1 className="shell__title">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            if (!current) navigate('/');
          }}
        >
          Rock Paper Scissors
        </a>
      </h1>
      {connection.status === 'closed' && (
        <p className="banner" role="alert">
          {connection.closedReason ?? 'Disconnected.'} Reload the page to reconnect.
        </p>
      )}
      {status === 'loading' && <p className="muted">Loading…</p>}
      {status === 'anonymous' && (
        <>
          {lobbySlug && <p className="muted">Log in or create an account to join the lobby.</p>}
          {DevAccounts && (
            <Suspense fallback={null}>
              <DevAccounts />
            </Suspense>
          )}
          <AuthScreen />
        </>
      )}
      {status === 'authenticated' &&
        (current ? (
          <BattleScreen />
        ) : lobbySlug ? (
          <LobbyScreen slug={lobbySlug} />
        ) : (
          <div className="stack">
            <ProfileScreen />
            <QueuePanel />
            <LobbiesPanel />
          </div>
        ))}
    </main>
  );
}
