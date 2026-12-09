import { formatCents, selectLobbyPlayers } from '@jnp/client-core';
import type { PublicPlayer } from '@jnp/shared';
import { useState } from 'react';
import { realtime, session } from '../client';
import {
  ChallengeForm,
  ChallengeNoticeBar,
  IncomingChallenge,
  OutgoingChallenge,
} from '../components/ChallengeDialogs';
import { useStore } from '../hooks/useStore';
import { lobbyUrl, navigate } from '../router';
import { AvatarIcon } from '../skins/avatars';

/** A lobby page. Presence (join/leave) follows the route — see App — not this component. */
export function LobbyScreen({ slug }: { slug: string }) {
  const lobby = useStore(realtime.lobby.store);
  const { user, balanceCents } = useStore(session.store);
  const challenge = useStore(realtime.challenges.store);
  const queue = useStore(realtime.matchmaking.store);
  const [target, setTarget] = useState<PublicPlayer | null>(null);
  const [copied, setCopied] = useState(false);

  if (lobby.status === 'gone') {
    return (
      <section className="card" data-testid="lobby-gone">
        <h2 className="card__title">Can&apos;t join this lobby</h2>
        <p>{lobby.error?.message ?? 'This lobby has closed.'}</p>
        <button className="button button--primary" onClick={() => navigate('/')}>
          Back to home
        </button>
      </section>
    );
  }
  if (!lobby.current || lobby.current.slug !== slug || !user) {
    return <p className="muted">Joining lobby…</p>;
  }

  const current = lobby.current;
  const players = selectLobbyPlayers(current, user.id);
  const host = players.find((p) => p.isHost);
  const canChallenge = !challenge.pending && queue.pool === null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(lobbyUrl(slug));
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      /* the link is visible in the field; the user can copy it manually */
    }
  };

  return (
    <div className="stack">
      <section className="card" data-testid="lobby">
        <div className="card__header">
          <h2 className="card__title">{host ? `${host.username}'s lobby` : 'Lobby'}</h2>
          <button className="button" onClick={() => navigate('/')} data-testid="lobby-leave">
            Leave
          </button>
        </div>

        <label className="field">
          <span>Invite link</span>
          <div className="row">
            <input
              className="input row__grow"
              readOnly
              value={lobbyUrl(slug)}
              onFocus={(e) => e.currentTarget.select()}
              data-testid="lobby-link"
            />
            <button className="button" onClick={() => void copy()}>
              {copied ? 'Copied!' : 'Copy'}
            </button>
          </div>
        </label>

        <ul className="list" data-testid="lobby-players">
          {players.map((p) => (
            <li key={p.id} className="list__row" data-testid={`lobby-player-${p.username}`}>
              <AvatarIcon avatar={p.avatar} size={28} />
              <span className="list__main">
                <strong>{p.username}</strong>
                {p.isMe && <span className="badge">You</span>}
                {p.isHost && <span className="badge">Host</span>}
                {p.inMatch && <span className="badge badge--warn">In a match</span>}
              </span>
              {!p.isMe && (
                <button
                  className="button"
                  onClick={() => setTarget(p)}
                  disabled={!canChallenge || p.inMatch}
                  data-testid={`challenge-${p.username}`}
                >
                  Challenge
                </button>
              )}
            </li>
          ))}
        </ul>
        <p className="muted">
          {players.length}/{current.maxPlayers} players
          {queue.pool !== null &&
            ` · you're queued for ${formatCents(queue.pool)} — leave the queue to challenge`}
        </p>

        {target && (
          <ChallengeForm
            target={target}
            defaultHearts={current.defaultHearts}
            balanceCents={balanceCents ?? 0}
            onClose={() => setTarget(null)}
          />
        )}
      </section>

      <OutgoingChallenge />
      <ChallengeNoticeBar />
      <IncomingChallenge />
    </div>
  );
}
