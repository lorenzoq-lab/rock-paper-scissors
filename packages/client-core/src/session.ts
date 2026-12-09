/**
 * Session store + intents. The UI reads `store` and calls `intents.*`; it never talks to the
 * API directly. Phase 3 will feed `wallet:balance` WebSocket events into the same store.
 */
import type {
  Avatar,
  ErrorCode,
  LoginRequest,
  MeResponse,
  PublicPlayer,
  SignupRequest,
} from '@jnp/shared';
import { ApiError, type Api } from './api';
import { createStore, type Store } from './store';

export interface SessionError {
  code: ErrorCode;
  message: string;
}

export interface SessionState {
  status: 'loading' | 'anonymous' | 'authenticated';
  user: PublicPlayer | null;
  balanceCents: number | null;
  /** A request is in flight (disable buttons, show spinners). */
  pending: boolean;
  /** Last failed intent, cleared by the next one. */
  error: SessionError | null;
}

export interface SessionIntents {
  /** Restores the session from the cookie on app start. */
  load(): Promise<void>;
  signup(input: SignupRequest): Promise<boolean>;
  login(input: LoginRequest): Promise<boolean>;
  logout(): Promise<void>;
  setAvatar(avatar: Avatar): Promise<boolean>;
  clearError(): void;
  /** Server-pushed balance update (WebSocket). */
  applyBalance(balanceCents: number): void;
  /** Server-pushed profile + balance snapshot (WebSocket connect). */
  applyServerState(user: PublicPlayer, balanceCents: number): void;
}

export interface SessionController {
  store: Store<SessionState>;
  intents: SessionIntents;
}

const initialState: SessionState = {
  status: 'loading',
  user: null,
  balanceCents: null,
  pending: false,
  error: null,
};

const toError = (err: unknown): SessionError =>
  err instanceof ApiError
    ? { code: err.code, message: err.message }
    : { code: 'INTERNAL', message: 'Something went wrong.' };

export function createSession(api: Api): SessionController {
  const store = createStore<SessionState>(initialState);

  const signedIn = (me: MeResponse): SessionState => ({
    status: 'authenticated',
    user: me.user,
    balanceCents: me.balanceCents,
    pending: false,
    error: null,
  });
  const signedOut = (error: SessionError | null = null): SessionState => ({
    status: 'anonymous',
    user: null,
    balanceCents: null,
    pending: false,
    error,
  });

  /** Runs an intent: marks pending, applies the result, records any error. */
  async function run(fn: () => Promise<SessionState>): Promise<boolean> {
    store.set((s) => ({ ...s, pending: true, error: null }));
    try {
      store.set(await fn());
      return true;
    } catch (err) {
      store.set((s) => ({ ...s, pending: false, error: toError(err) }));
      return false;
    }
  }

  const intents: SessionIntents = {
    async load() {
      const ok = await run(async () => {
        const me = await api.me();
        return me ? signedIn(me) : signedOut();
      });
      if (!ok) store.set((s) => ({ ...s, status: 'anonymous' }));
    },
    signup: (input) => run(async () => signedIn(await api.signup(input))),
    login: (input) => run(async () => signedIn(await api.login(input))),
    async logout() {
      await run(async () => {
        await api.logout();
        return signedOut();
      });
    },
    setAvatar: (avatar) => run(async () => signedIn(await api.updateProfile({ avatar }))),
    clearError: () => store.set((s) => (s.error ? { ...s, error: null } : s)),
    applyBalance: (balanceCents) =>
      store.set((s) => (s.status === 'authenticated' ? { ...s, balanceCents } : s)),
    applyServerState: (user, balanceCents) =>
      store.set((s) => (s.status === 'authenticated' ? { ...s, user, balanceCents } : s)),
  };

  return { store, intents };
}
