import { PASSWORD_MIN, USERNAME_MAX, USERNAME_MIN, type Avatar } from '@jnp/shared';
import { useState, type FormEvent } from 'react';
import { session } from '../client';
import { AvatarPicker } from '../components/AvatarPicker';
import { useStore } from '../hooks/useStore';

type Mode = 'login' | 'signup';

export function AuthScreen() {
  const { pending, error } = useStore(session.store);
  const [mode, setMode] = useState<Mode>('signup');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [avatar, setAvatar] = useState<Avatar>('circle');

  const switchMode = (next: Mode) => {
    setMode(next);
    session.intents.clearError();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'signup') void session.intents.signup({ username, password, avatar });
    else void session.intents.login({ username, password });
  };

  return (
    <section className="card">
      <div className="tabs" role="tablist">
        {(['signup', 'login'] as const).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            className="tabs__tab"
            onClick={() => switchMode(m)}
          >
            {m === 'signup' ? 'Create account' : 'Log in'}
          </button>
        ))}
      </div>

      <form className="form" onSubmit={submit}>
        <label className="field">
          <span>Username</span>
          <input
            className="input"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            minLength={mode === 'signup' ? USERNAME_MIN : 1}
            maxLength={USERNAME_MAX}
            required
          />
        </label>

        <label className="field">
          <span>Password</span>
          <input
            className="input"
            type="password"
            autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            minLength={mode === 'signup' ? PASSWORD_MIN : 1}
            required
          />
        </label>

        {mode === 'signup' && (
          <div className="field">
            <span>Avatar</span>
            <AvatarPicker value={avatar} onChange={setAvatar} disabled={pending} />
          </div>
        )}

        {error && (
          <p className="form__error" role="alert">
            {error.message}
          </p>
        )}

        <button className="button button--primary" type="submit" disabled={pending}>
          {pending ? 'Please wait…' : mode === 'signup' ? 'Create account — get $50' : 'Log in'}
        </button>
      </form>
    </section>
  );
}
