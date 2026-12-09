import { ApiError } from '@jnp/client-core';
import { useEffect, useState } from 'react';
import { api, realtime } from '../client';
import { useStore } from '../hooks/useStore';
import { lobbyPath, navigate } from '../router';
import { AvatarIcon } from '../skins/avatars';

/** Home-screen list of public lobbies (live) + "Create lobby". */
export function LobbiesPanel() {
  const { directory } = useStore(realtime.lobby.store);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    realtime.lobby.intents.browse();
    return () => realtime.lobby.intents.stopBrowsing();
  }, []);

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      const { slug } = await api.createLobby();
      navigate(lobbyPath(slug));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create a lobby.');
      setCreating(false);
    }
  };

  return (
    <section className="card" aria-labelledby="lobbies-title">
      <div className="card__header">
        <h2 id="lobbies-title" className="card__title">
          Lobbies
        </h2>
        <button
          className="button button--primary"
          onClick={() => void create()}
          disabled={creating}
          data-testid="create-lobby"
        >
          {creating ? 'Creating…' : 'Create lobby'}
        </button>
      </div>

      {directory.length === 0 ? (
        <p className="muted">No open lobbies. Create one and share the link!</p>
      ) : (
        <ul className="list" data-testid="lobby-directory">
          {directory.map((l) => (
            <li key={l.slug} className="list__row">
              <AvatarIcon avatar={l.host.avatar} size={28} />
              <span className="list__main">
                <strong>{l.host.username}</strong>
                <span className="muted">'s lobby</span>
              </span>
              <span className="muted" data-testid={`lobby-${l.slug}-count`}>
                {l.count}/{l.max}
              </span>
              <button
                className="button"
                onClick={() => navigate(lobbyPath(l.slug))}
                disabled={l.count >= l.max}
              >
                {l.count >= l.max ? 'Full' : 'Join'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="form__error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
