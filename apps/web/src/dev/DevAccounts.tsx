/**
 * DEV BUILD ONLY — one-click test accounts so you can play against yourself locally.
 *
 * Open each player in its own tab on a different *.localhost hostname (separate cookies =
 * separate sessions):
 *   http://p1.localhost:5173  → dev_p1
 *   http://p2.localhost:5173  → dev_p2
 *
 * These accounts exist only in your local dev database. The App only renders this component
 * when `import.meta.env.DEV` is true, so Vite drops it (and the password) from production builds.
 */
import type { Avatar } from '@rps/shared';
import { useState } from 'react';
import { session } from '../client';
import { AvatarIcon } from '../skins/avatars';
import './dev.css';

/** Local-only test password shared by the dev accounts (never used outside `pnpm dev`). */
const DEV_PASSWORD = 'dev-only-local-password';

const DEV_PLAYERS: { username: string; avatar: Avatar; host: string }[] = [
  { username: 'dev_p1', avatar: 'circle', host: 'p1.localhost' },
  { username: 'dev_p2', avatar: 'triangle', host: 'p2.localhost' },
  { username: 'dev_p3', avatar: 'square', host: 'p3.localhost' },
];

/** Logs in; if the account doesn't exist yet, creates it. */
async function playAs(username: string, avatar: Avatar) {
  const loggedIn = await session.intents.login({ username, password: DEV_PASSWORD });
  if (loggedIn) return;
  if (session.store.get().error?.code === 'INVALID_CREDENTIALS') {
    await session.intents.signup({ username, password: DEV_PASSWORD, avatar });
  }
}

export function DevAccounts() {
  const [busy, setBusy] = useState(false);
  const here = location.hostname;
  const suggested = DEV_PLAYERS.find((p) => p.host === here);
  const port = location.port ? `:${location.port}` : '';
  const path = location.pathname;

  return (
    <section className="card dev-accounts" data-testid="dev-accounts">
      <p className="dev-accounts__title">
        <strong>Dev build</strong> · quick test accounts
      </p>
      <div className="dev-accounts__buttons">
        {DEV_PLAYERS.map((p) => (
          <button
            key={p.username}
            className={`button${p === suggested ? ' button--primary' : ''}`}
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void playAs(p.username, p.avatar).finally(() => setBusy(false));
            }}
            data-testid={`dev-login-${p.username}`}
          >
            <AvatarIcon avatar={p.avatar} size={16} /> Play as {p.username}
          </button>
        ))}
      </div>
      <p className="muted dev-accounts__tip">
        Two players in one browser: open each in its own tab —{' '}
        {DEV_PLAYERS.slice(0, 2).map((p, i) => (
          <span key={p.host}>
            {i > 0 && ' and '}
            <a href={`http://${p.host}${port}${path}`}>
              {p.host}
              {port}
            </a>
          </span>
        ))}
        . Each address keeps its own login.
      </p>
    </section>
  );
}
