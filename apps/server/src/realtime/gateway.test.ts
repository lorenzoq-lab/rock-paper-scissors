/**
 * End-to-end protocol tests: real server, real WebSockets, real (PGlite) database.
 */
import {
  API,
  SESSION_COOKIE,
  WS_PATH,
  type Card,
  type ClientMessage,
  type ServerMessage,
  type ServerMessageOf,
  type ServerMessageType,
} from '@jnp/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import type { DbHandle } from '../db/client';
import { checkLedgerInvariants } from '../services/ledger-invariants';
import { createTestDb } from '../test/db';
import { waitFor } from '../test/outbox';

const config = loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMIT_PER_MIN: '1000' });
let handle: DbHandle;
let app: FastifyInstance;
let wsUrl: string;

beforeAll(async () => {
  handle = await createTestDb();
  app = await buildApp(config, {
    db: handle.db,
    matchConfig: { introMs: 0, roundMs: 400, graceMs: 20, revealMs: 0 },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  wsUrl = `ws://127.0.0.1:${address.port}${WS_PATH}`;
});
afterAll(async () => {
  await app.close();
  await handle.close();
});

let n = 0;
async function signup() {
  const username = `ws_user_${++n}_${Math.floor(Math.random() * 1e6)}`;
  const res = await app.inject({
    method: 'POST',
    url: API.signup,
    payload: { username, password: 'correct-horse', avatar: 'circle' },
  });
  const token = res.cookies.find((c) => c.name === SESSION_COOKIE)!.value;
  return { id: res.json().user.id as string, username, token };
}

class TestClient {
  readonly messages: ServerMessage[] = [];
  closeCode: number | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.messages.push(JSON.parse(data.toString()) as ServerMessage));
    ws.on('close', (code) => {
      this.closeCode = code;
    });
  }

  static connect(token: string | null, origin: string = config.webOrigin) {
    return new Promise<TestClient>((resolve, reject) => {
      const headers: Record<string, string> = { origin };
      if (token) headers.cookie = `${SESSION_COOKIE}=${token}`;
      const ws = new WebSocket(wsUrl, { headers });
      const client = new TestClient(ws);
      ws.once('open', () => resolve(client));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  send(message: ClientMessage | Record<string, unknown> | string) {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  all<T extends ServerMessageType>(t: T): ServerMessageOf<T>[] {
    return this.messages.filter((m): m is ServerMessageOf<T> => m.t === t);
  }

  async next<T extends ServerMessageType>(
    t: T,
    where: (m: ServerMessageOf<T>) => boolean = () => true,
  ): Promise<ServerMessageOf<T>> {
    await waitFor(() => this.all(t).some(where), 5_000, t);
    return this.all(t).find(where)!;
  }

  close() {
    this.ws.close();
  }
}

describe('connection security', () => {
  it('refuses an upgrade without a session', async () => {
    await expect(TestClient.connect(null)).rejects.toThrow('HTTP 401');
  });

  it('refuses a forged session', async () => {
    await expect(TestClient.connect('forged')).rejects.toThrow('HTTP 401');
  });

  it('refuses a cross-site origin (WebSocket hijacking)', async () => {
    const { token } = await signup();
    await expect(TestClient.connect(token, 'https://evil.example')).rejects.toThrow('HTTP 403');
  });
});

describe('connect + basic protocol', () => {
  it('sends a session snapshot and live queue counts on connect', async () => {
    const u = await signup();
    const c = await TestClient.connect(u.token);
    const state = await c.next('session:state');
    expect(state.d).toMatchObject({
      user: { id: u.id, username: u.username },
      balanceCents: 5_000,
      queuePool: null,
      activeMatch: null,
    });
    expect((await c.next('queue:counts')).d.counts).toHaveProperty('500');
    c.close();
  });

  it('answers ping with the server time (clock sync)', async () => {
    const c = await TestClient.connect((await signup()).token);
    const before = Date.now();
    c.send({ t: 'ping', d: { clientTs: 123 } });
    const pong = await c.next('pong');
    expect(pong.d.clientTs).toBe(123);
    expect(pong.d.serverTs).toBeGreaterThanOrEqual(before);
    c.close();
  });

  it.each([
    ['malformed JSON', '{oops'],
    ['unknown type', { t: 'wallet:add', d: { cents: 100 } }],
    ['extra fields', { t: 'queue:join', d: { pool: 500, cheat: true } }],
    ['bad pool', { t: 'queue:join', d: { pool: 1 } }],
  ])('rejects %s with BAD_REQUEST and keeps the socket open', async (_label, frame) => {
    const c = await TestClient.connect((await signup()).token);
    c.send(frame as string);
    expect((await c.next('error')).d.code).toBe('BAD_REQUEST');
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    c.close();
  });

  it('echoes the request id on errors', async () => {
    const c = await TestClient.connect((await signup()).token);
    c.send({ t: 'lobby:join', rid: 'r-42', d: { slug: 'some-lobby' } });
    const err = await c.next('error');
    expect(err).toMatchObject({ rid: 'r-42', d: { code: 'NOT_FOUND' } });
    c.close();
  });

  it('rate-limits a flood of messages', async () => {
    const c = await TestClient.connect((await signup()).token);
    for (let i = 0; i < 60; i++) c.send({ t: 'ping', d: { clientTs: i } });
    const limited = await c.next('error', (m) => m.d.code === 'RATE_LIMITED');
    expect(limited).toBeTruthy();
    expect(c.all('pong').length).toBeLessThan(60);
    c.close();
  });

  it('a second connection replaces the first', async () => {
    const u = await signup();
    const first = await TestClient.connect(u.token);
    const second = await TestClient.connect(u.token);
    await waitFor(() => first.closeCode !== null);
    expect(first.closeCode).toBe(4001);
    expect(second.ws.readyState).toBe(WebSocket.OPEN);
    second.close();
  });

  it('logout closes the socket', async () => {
    const u = await signup();
    const c = await TestClient.connect(u.token);
    await c.next('session:state');
    await app.inject({ method: 'POST', url: API.logout, cookies: { [SESSION_COOKIE]: u.token } });
    await waitFor(() => c.closeCode !== null);
    expect(c.closeCode).toBe(4002);
  });

  it('closing the socket while queued removes the player from the pool', async () => {
    const u = await signup();
    const c = await TestClient.connect(u.token);
    c.send({ t: 'queue:join', d: { pool: 1_500 } });
    await c.next('queue:joined');
    expect(app.services.matchmaking.poolOf(u.id)).toBe(1_500);
    c.close();
    await waitFor(() => app.services.matchmaking.poolOf(u.id) === null);
  });
});

describe('a full $5 match over WebSockets', () => {
  it('queues, pairs, plays, settles — and never leaks a card early', async () => {
    const [ua, ub] = [await signup(), await signup()];
    const [a, b] = [await TestClient.connect(ua.token), await TestClient.connect(ub.token)];
    await a.next('session:state');
    await b.next('session:state');

    a.send({ t: 'queue:join', d: { pool: 500 } });
    await a.next('queue:joined');
    // a sees the live count go up
    await a.next('queue:counts', (m) => m.d.counts['500']! >= 1);
    b.send({ t: 'queue:join', d: { pool: 500 } });

    const foundA = await a.next('match:found');
    const foundB = await b.next('match:found');
    expect(foundA.d.matchId).toBe(foundB.d.matchId);
    expect(foundA.d.opponent.username).toBe(ub.username);
    const matchId = foundA.d.matchId;
    expect((await a.next('wallet:balance')).d.balanceCents).toBe(4_500);

    // a's player plays "rock" every round; b plays scissors (a wins), then rock (tie), then scissors.
    const plays: [Card, Card][] = [
      ['rock', 'scissors'],
      ['rock', 'rock'],
      ['rock', 'scissors'],
      ['rock', 'scissors'],
    ];
    for (const [i, [ca, cb]] of plays.entries()) {
      const round = i + 1;
      await a.next('match:round_start', (m) => m.d.round === round);
      await b.next('match:round_start', (m) => m.d.round === round);

      const bBefore = b.messages.length;
      a.send({ t: 'match:pick', d: { matchId, round, card: ca } });
      await b.next('match:opponent_locked', (m) => m.d.round === round);
      await a.next('match:pick_ack', (m) => m.d.round === round);

      // Everything b received after a locked in, up to now, must not reveal a's card.
      const leaked = b.messages.slice(bBefore);
      expect(leaked.map((m) => m.t)).toEqual(['match:opponent_locked']);
      expect(JSON.stringify(leaked)).not.toContain(ca);

      b.send({ t: 'match:pick', d: { matchId, round, card: cb } });
      const result = await b.next('match:round_result', (m) => m.d.round === round);
      expect(result.d.cards).toEqual({ me: cb, opp: ca });
      if (round === 4) break;
    }

    const endA = await a.next('match:end');
    const endB = await b.next('match:end');
    expect(endA.d).toMatchObject({
      winner: 'me',
      reason: 'hearts',
      payoutCents: 1_000,
      balanceCents: 5_500,
    });
    expect(endB.d).toMatchObject({ winner: 'opp', payoutCents: 0, balanceCents: 4_500 });

    const me = async (token: string) =>
      (
        await app.inject({ method: 'GET', url: API.me, cookies: { [SESSION_COOKIE]: token } })
      ).json();
    expect((await me(ua.token)).balanceCents).toBe(5_500);
    expect((await me(ub.token)).balanceCents).toBe(4_500);
    expect(await checkLedgerInvariants(handle.db)).toEqual([]);

    // Both are free to queue again.
    a.send({ t: 'queue:join', d: { pool: 500 } });
    await a.next('queue:joined', () => a.all('queue:joined').length >= 2);
    a.close();
    b.close();
  });

  it('a player who reconnects mid-match gets the live match in the snapshot', async () => {
    const [ua, ub] = [await signup(), await signup()];
    const [a, b] = [await TestClient.connect(ua.token), await TestClient.connect(ub.token)];
    a.send({ t: 'queue:join', d: { pool: 1_000 } });
    await a.next('queue:joined');
    b.send({ t: 'queue:join', d: { pool: 1_000 } });
    const found = await a.next('match:found');
    await a.next('match:round_start');
    b.send({ t: 'match:pick', d: { matchId: found.d.matchId, round: 1, card: 'paper' } });
    await a.next('match:opponent_locked');

    a.close();
    const again = await TestClient.connect(ua.token);
    const state = await again.next('session:state');
    expect(state.d.activeMatch).toMatchObject({
      matchId: found.d.matchId,
      round: 1,
      oppPickLocked: true,
      myPickLocked: false,
    });
    expect(JSON.stringify(state)).not.toContain('paper');
    again.close();
    b.close();
  });
});

describe('local two-player testing (dev only)', () => {
  it('accepts p1.localhost / p2.localhost origins for signup and WebSocket', async () => {
    for (const origin of ['http://p1.localhost:5173', 'http://p2.localhost:5173']) {
      const res = await app.inject({
        method: 'POST',
        url: API.signup,
        headers: { origin },
        payload: {
          username: `lh_${Math.floor(Math.random() * 1e7)}`,
          password: 'correct-horse',
          avatar: 'circle',
        },
      });
      expect(res.statusCode).toBe(201);
      const token = res.cookies.find((c) => c.name === SESSION_COOKIE)!.value;
      const c = await TestClient.connect(token, origin);
      expect((await c.next('session:state')).d.balanceCents).toBe(5_000);
      c.close();
    }
  });
});
