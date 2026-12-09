import { formatCents } from '@jnp/client-core';
import { session } from '../client';
import { AvatarPicker } from '../components/AvatarPicker';
import { useStore } from '../hooks/useStore';
import { AvatarIcon } from '../skins/avatars';

export function ProfileScreen() {
  const { user, balanceCents, pending, error } = useStore(session.store);
  if (!user) return null;

  return (
    <section className="card">
      <header className="profile">
        <AvatarIcon avatar={user.avatar} size={64} />
        <div>
          <h2 className="profile__name">{user.username}</h2>
          <p className="profile__balance" data-testid="balance">
            {balanceCents === null ? '—' : formatCents(balanceCents)}
          </p>
        </div>
      </header>

      <div className="field">
        <span>Change avatar</span>
        <AvatarPicker
          value={user.avatar}
          onChange={(a) => void session.intents.setAvatar(a)}
          disabled={pending}
        />
      </div>

      {error && (
        <p className="form__error" role="alert">
          {error.message}
        </p>
      )}

      <button className="button" onClick={() => void session.intents.logout()} disabled={pending}>
        Log out
      </button>
    </section>
  );
}
