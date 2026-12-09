import type { MeResponse } from '@jnp/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApi, type Api } from './api';
import { formatCents } from './format';
import { createSession } from './session';

const me: MeResponse = {
  user: { id: '3f2b8c4e-9d1a-4e7b-8f6c-2a5d9e0b1c3d', username: 'alice', avatar: 'circle' },
  balanceCents: 5_000,
};

function fakeApi(overrides: Partial<Api> = {}): Api {
  return {
    health: vi.fn(),
    signup: vi.fn(async () => me),
    login: vi.fn(async () => me),
    logout: vi.fn(async () => {}),
    me: vi.fn(async () => null),
    updateProfile: vi.fn(async ({ avatar }) => ({ ...me, user: { ...me.user, avatar } })),
    createLobby: vi.fn(),
    getLobby: vi.fn(),
    ...overrides,
  };
}

describe('session intents', () => {
  it('load() → anonymous when there is no session', async () => {
    const { store, intents } = createSession(fakeApi());
    expect(store.get().status).toBe('loading');
    await intents.load();
    expect(store.get()).toMatchObject({ status: 'anonymous', user: null, pending: false });
  });

  it('load() → authenticated when the cookie is valid', async () => {
    const { store, intents } = createSession(fakeApi({ me: async () => me }));
    await intents.load();
    expect(store.get()).toMatchObject({ status: 'authenticated', balanceCents: 5_000 });
  });

  it('signup marks pending, then authenticates', async () => {
    const { store, intents } = createSession(fakeApi());
    const states: boolean[] = [];
    store.subscribe((s) => states.push(s.pending));
    const ok = await intents.signup({
      username: 'alice',
      password: 'correct-horse',
      avatar: 'circle',
    });
    expect(ok).toBe(true);
    expect(states).toEqual([true, false]);
    expect(store.get().user?.username).toBe('alice');
  });

  it('a failed login keeps the user signed out and exposes the error', async () => {
    const api = fakeApi({
      login: async () => {
        throw new ApiError('INVALID_CREDENTIALS', 'Wrong username or password.', 401);
      },
    });
    const { store, intents } = createSession(api);
    await intents.load();
    const ok = await intents.login({ username: 'alice', password: 'nope-nope' });
    expect(ok).toBe(false);
    expect(store.get()).toMatchObject({
      status: 'anonymous',
      pending: false,
      error: { code: 'INVALID_CREDENTIALS' },
    });
    intents.clearError();
    expect(store.get().error).toBeNull();
  });

  it('setAvatar updates the user', async () => {
    const { store, intents } = createSession(fakeApi({ me: async () => me }));
    await intents.load();
    await intents.setAvatar('square');
    expect(store.get().user?.avatar).toBe('square');
  });

  it('logout clears the user', async () => {
    const { store, intents } = createSession(fakeApi({ me: async () => me }));
    await intents.load();
    await intents.logout();
    expect(store.get()).toMatchObject({ status: 'anonymous', user: null, balanceCents: null });
  });

  it('applyBalance only applies while signed in', async () => {
    const { store, intents } = createSession(fakeApi({ me: async () => me }));
    intents.applyBalance(1);
    expect(store.get().balanceCents).toBeNull();
    await intents.load();
    intents.applyBalance(4_500);
    expect(store.get().balanceCents).toBe(4_500);
  });
});

describe('createApi', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('maps server error bodies to ApiError', async () => {
    const api = createApi('', async () =>
      json(409, { error: { code: 'USERNAME_TAKEN', message: 'That username is taken.' } }),
    );
    await expect(
      api.signup({ username: 'alice', password: 'correct-horse', avatar: 'circle' }),
    ).rejects.toMatchObject({ code: 'USERNAME_TAKEN', status: 409 });
  });

  it('me() returns null when unauthenticated', async () => {
    const api = createApi('', async () =>
      json(401, { error: { code: 'UNAUTHENTICATED', message: 'Please log in.' } }),
    );
    expect(await api.me()).toBeNull();
  });

  it('reports network failures as ApiError', async () => {
    const api = createApi('', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(api.login({ username: 'a', password: 'b' })).rejects.toBeInstanceOf(ApiError);
  });

  it('rejects a malformed success response', async () => {
    const api = createApi('', async () => json(200, { user: { username: 'x' } }));
    await expect(api.me()).rejects.toThrow();
  });
});

describe('formatCents', () => {
  it.each([
    [5_000, '$50'],
    [450, '$4.50'],
    [5, '$0.05'],
    [123_456_78, '$123,456.78'],
    [-1_500, '-$15'],
  ])('%i → %s', (cents, expected) => {
    expect(formatCents(cents)).toBe(expected);
  });
});
