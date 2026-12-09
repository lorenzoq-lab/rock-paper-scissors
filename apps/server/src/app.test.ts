import { API, SESSION_COOKIE, SIGNUP_BONUS_CENTS } from '@rps/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import type { DbHandle } from './db/client';
import { checkLedgerInvariants } from './services/ledger-invariants';
import { createTestDb } from './test/db';

let handle: DbHandle;
let app: FastifyInstance;
const config = loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMIT_PER_MIN: '1000' });

beforeAll(async () => {
  handle = await createTestDb();
  app = await buildApp(config, { db: handle.db });
});
afterAll(async () => {
  await app.close();
  await handle.close();
});

let n = 0;
const uniqueName = () => `player_${++n}_${Math.floor(Math.random() * 1e6)}`;

function sessionCookie(res: {
  cookies: { name: string; value: string }[];
}): Record<string, string> {
  const c = res.cookies.find((c) => c.name === SESSION_COOKIE);
  return c ? { [SESSION_COOKIE]: c.value } : {};
}

async function signup(username = uniqueName(), password = 'correct-horse', avatar = 'triangle') {
  const res = await app.inject({
    method: 'POST',
    url: API.signup,
    payload: { username, password, avatar },
  });
  return { res, username, password, cookies: sessionCookie(res) };
}

describe('health', () => {
  it('GET /api/health returns ok', async () => {
    const res = await app.inject({ method: 'GET', url: API.health });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
  });
});

describe('signup', () => {
  it('creates the account with $50, the chosen avatar, and a session', async () => {
    const { res, username, cookies } = await signup(undefined, undefined, 'square');
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      user: { username, avatar: 'square' },
      balanceCents: SIGNUP_BONUS_CENTS,
    });

    const cookie = res.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });

    const me = await app.inject({ method: 'GET', url: API.me, cookies });
    expect(me.statusCode).toBe(200);
    expect(me.json().balanceCents).toBe(SIGNUP_BONUS_CENTS);
    expect(await checkLedgerInvariants(handle.db)).toEqual([]);
  });

  it('rejects a duplicate username, case-insensitively', async () => {
    const { username } = await signup();
    const { res } = await signup(username.toUpperCase());
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('USERNAME_TAKEN');
  });

  it.each([
    ['short username', { username: 'ab', password: 'correct-horse', avatar: 'circle' }],
    ['bad characters', { username: 'bad name!', password: 'correct-horse', avatar: 'circle' }],
    ['short password', { username: 'okname', password: 'short', avatar: 'circle' }],
    ['unknown avatar', { username: 'okname2', password: 'correct-horse', avatar: 'hexagon' }],
    [
      'extra fields',
      { username: 'okname3', password: 'correct-horse', avatar: 'circle', balanceCents: 1e9 },
    ],
  ])('rejects %s', async (_label, payload) => {
    const res = await app.inject({ method: 'POST', url: API.signup, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });

  it('never stores the password in plain text', async () => {
    const { username, password } = await signup();
    const rows = await handle.db.query.users.findMany();
    const row = rows.find((r) => r.username === username);
    expect(row?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(row?.passwordHash).not.toContain(password);
  });
});

describe('login / logout', () => {
  it('logs in with the right password (username case-insensitive)', async () => {
    const { username, password } = await signup();
    const res = await app.inject({
      method: 'POST',
      url: API.login,
      payload: { username: username.toUpperCase(), password },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.username).toBe(username);
    expect(sessionCookie(res)).toHaveProperty(SESSION_COOKIE);
  });

  it('gives the same error for wrong password and unknown user', async () => {
    const { username } = await signup();
    const wrong = await app.inject({
      method: 'POST',
      url: API.login,
      payload: { username, password: 'wrong-password' },
    });
    const unknown = await app.inject({
      method: 'POST',
      url: API.login,
      payload: { username: 'nobody_here_123', password: 'whatever-pass' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it('logout revokes the session server-side', async () => {
    const { cookies } = await signup();
    const out = await app.inject({ method: 'POST', url: API.logout, cookies });
    expect(out.statusCode).toBe(204);
    const me = await app.inject({ method: 'GET', url: API.me, cookies });
    expect(me.statusCode).toBe(401);
  });
});

describe('profile', () => {
  it('requires a session', async () => {
    const res = await app.inject({ method: 'GET', url: API.me });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('ignores a forged session token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: API.me,
      cookies: { [SESSION_COOKIE]: 'forged-token' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('changes the avatar', async () => {
    const { cookies } = await signup(undefined, undefined, 'circle');
    const res = await app.inject({
      method: 'PATCH',
      url: API.me,
      cookies,
      payload: { avatar: 'triangle' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.avatar).toBe('triangle');
  });

  it('cannot change anything but the avatar', async () => {
    const { cookies } = await signup();
    const res = await app.inject({
      method: 'PATCH',
      url: API.me,
      cookies,
      payload: { avatar: 'circle', balanceCents: 999_999 },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('security', () => {
  it('rejects state-changing requests from another origin', async () => {
    const res = await app.inject({
      method: 'POST',
      url: API.signup,
      headers: { origin: 'https://evil.example' },
      payload: { username: uniqueName(), password: 'correct-horse', avatar: 'circle' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts requests from the web origin', async () => {
    const res = await app.inject({
      method: 'POST',
      url: API.signup,
      headers: { origin: config.webOrigin },
      payload: { username: uniqueName(), password: 'correct-horse', avatar: 'circle' },
    });
    expect(res.statusCode).toBe(201);
  });

  it('rate-limits login attempts', async () => {
    const strict = await buildApp(loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMIT_PER_MIN: '3' }), {
      db: handle.db,
    });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await strict.inject({
        method: 'POST',
        url: API.login,
        payload: { username: 'nobody', password: 'nothing-here' },
      });
      codes.push(res.statusCode);
    }
    await strict.close();
    expect(codes).toEqual([401, 401, 401, 429, 429]);
  });
});

describe('loadConfig', () => {
  it('uses on-disk PGlite in development and in-memory PGlite in tests', () => {
    expect(loadConfig({}).databaseUrl).toBe('pglite:.data/pglite');
    expect(loadConfig({ NODE_ENV: 'test' }).databaseUrl).toBe('pglite:memory');
  });

  it('requires a postgres:// DATABASE_URL in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'pglite:memory' })).toThrow(
      /postgres/,
    );
  });
});

describe('lobby HTTP API', () => {
  it('creates a lobby (auth required) and serves its summary for the share link', async () => {
    const anon = await app.inject({ method: 'POST', url: API.lobbies, payload: {} });
    expect(anon.statusCode).toBe(401);

    const { cookies, username } = await signup();
    const created = await app.inject({
      method: 'POST',
      url: API.lobbies,
      cookies,
      payload: { defaultHearts: 4 },
    });
    expect(created.statusCode).toBe(201);
    const { slug } = created.json() as { slug: string };

    const summary = await app.inject({ method: 'GET', url: API.lobby(slug) });
    expect(summary.json()).toMatchObject({ slug, host: { username }, count: 0, defaultHearts: 4 });

    expect((await app.inject({ method: 'GET', url: API.lobby('nosuchlobby') })).statusCode).toBe(
      404,
    );
    expect((await app.inject({ method: 'GET', url: API.lobby('BAD SLUG!') })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: API.lobbies })).json()).toHaveProperty(
      'lobbies',
    );
  });

  it('rejects invalid lobby settings', async () => {
    const { cookies } = await signup();
    const res = await app.inject({
      method: 'POST',
      url: API.lobbies,
      cookies,
      payload: { defaultHearts: 9 },
    });
    expect(res.statusCode).toBe(400);
  });
});
