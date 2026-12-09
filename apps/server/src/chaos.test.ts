/**
 * Chaos tests: the REAL server runs as a separate process with an on-disk database. We play
 * part of a match over real WebSockets, then SIGKILL the process (no shutdown hooks, no
 * cleanup — like a crash or power loss), restart it, and check that nobody lost money,
 * the books balance, and both players can play again.
 *
 * DB: a fresh on-disk PGlite directory, or real Postgres when TEST_DATABASE_URL is set (CI).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SESSION_COOKIE,
  WS_PATH,
  type ClientMessage,
  type ServerMessage,
  type ServerMessageOf,
  type ServerMessageType,
} from '@rps/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createDb } from './db/client';
import { checkLedgerInvariants } from './services/ledger-invariants';
import { createTestDb, usingRealPostgres } from './test/db';
import { waitFor } from './test/outbox';

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url));
const WEB_ORIGIN = 'http://localhost:5999';

let dbDir: string | null = null;
let databaseUrl: string;
let port: number;
let server: { child: ChildProcess; output: string[] } | null = null;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const base = () => `http://127.0.0.1:${port}`;

async function startServer() {
  const output: string[] = [];
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_URL: databaseUrl,
      WEB_ORIGIN,
      LOG_LEVEL: 'warn',
      AUTH_RATE_LIMIT_PER_MIN: '1000',
      RPS_ROUND_MS: '5000',
      RPS_INTRO_MS: '0',
      RPS_REVEAL_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => output.push(String(d)));
  child.stderr?.on('data', (d) => output.push(String(d)));
  server = { child, output };

  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${output.join('')}`);
    if (Date.now() - started > 45_000) throw new Error(`server did not start:\n${output.join('')}`);
    try {
      if ((await fetch(`${base()}/api/health`)).ok) return server;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Hard kill: no SIGTERM handler, no app.close(), no DB flush. */
async function crashServer() {
  const child = server!.child;
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await exited;
  server = null;
}

async function signup(name: string) {
  const username = `${name}_${Date.now() % 1_000_000}`;
  const res = await fetch(`${base()}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: `pw-${username}`, avatar: 'circle' }),
  });
  expect(res.status).toBe(201);
  const token = /rps_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
  return { username, token };
}

async function balanceOf(token: string): Promise<number> {
  const res = await fetch(`${base()}/api/me`, {
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  });
  return ((await res.json()) as { balanceCents: number }).balanceCents;
}

class Client {
  readonly messages: ServerMessage[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => this.messages.push(JSON.parse(String(d)) as ServerMessage));
    ws.on('error', () => {});
  }
  static connect(token: string) {
    return new Promise<Client>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, {
        headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: WEB_ORIGIN },
      });
      const c = new Client(ws);
      ws.once('open', () => resolve(c));
      ws.once('error', reject);
    });
  }
  send(m: ClientMessage) {
    this.ws.send(JSON.stringify(m));
  }
  async next<T extends ServerMessageType>(
    t: T,
    where: (m: ServerMessageOf<T>) => boolean = () => true,
  ) {
    const find = () =>
      this.messages.find(
        (m): m is ServerMessageOf<T> => m.t === t && where(m as ServerMessageOf<T>),
      );
    await waitFor(() => find() !== undefined, 10_000, t);
    return find()!;
  }
}

/** Two players queue for `pool` and get matched. */
async function startMatch(pool: 500 | 1_000 | 1_500, tokens: [string, string]) {
  const a = await Client.connect(tokens[0]);
  const b = await Client.connect(tokens[1]);
  a.send({ t: 'queue:join', d: { pool } });
  await a.next('queue:joined');
  b.send({ t: 'queue:join', d: { pool } });
  const found = await a.next('match:found');
  await b.next('match:found');
  return { a, b, matchId: found.d.matchId };
}

beforeAll(async () => {
  port = await freePort();
  if (usingRealPostgres) {
    const h = await createTestDb(); // migrate + truncate
    await h.close();
    databaseUrl = process.env.TEST_DATABASE_URL!;
  } else {
    dbDir = mkdtempSync(join(tmpdir(), 'rps-chaos-'));
    databaseUrl = `pglite:${dbDir}`;
  }
});

afterAll(async () => {
  if (server) await crashServer();
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
});

describe('server killed mid-match', () => {
  it('refunds both stakes on restart, balances the books, and frees both players', async () => {
    await startServer();
    const [ua, ub] = [await signup('chaos_a'), await signup('chaos_b')];
    const { a, b, matchId } = await startMatch(1_500, [ua.token, ub.token]);

    // Play one round so the match is genuinely mid-flight (a round row is persisted).
    await a.next('match:round_start', (m) => m.d.round === 1);
    a.send({ t: 'match:pick', d: { matchId, round: 1, card: 'rock' } });
    b.send({ t: 'match:pick', d: { matchId, round: 1, card: 'scissors' } });
    await b.next('match:round_result', (m) => m.d.round === 1);
    await a.next('match:round_start', (m) => m.d.round === 2);
    expect(await balanceOf(ua.token)).toBe(3_500); // $15 in escrow each

    const crashedPid = server!.child.pid;
    await crashServer();
    const restarted = await startServer();
    expect(restarted.child.pid).not.toBe(crashedPid);
    await waitFor(() => restarted.output.join('').includes('recovered interrupted matches'));
    expect(restarted.output.join('')).toMatch(/"recovered":1/);

    // Both stakes back; sessions survived the crash.
    expect(await balanceOf(ua.token)).toBe(5_000);
    expect(await balanceOf(ub.token)).toBe(5_000);

    // Both can play again (the DB's one-active-match-per-user index was released).
    const again = await startMatch(500, [ua.token, ub.token]);
    expect(again.matchId).not.toBe(matchId);
    expect(await balanceOf(ua.token)).toBe(4_500);
    again.a.ws.close();
    again.b.ws.close();

    // Crash again (mid-match #2), restart, and audit the books directly in the database.
    await crashServer();
    await startServer();
    expect(await balanceOf(ua.token)).toBe(5_000);
    await crashServer();

    const db = createDb(databaseUrl);
    try {
      expect(await checkLedgerInvariants(db.db)).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('a crash while players are only queued moves no money', async () => {
    await startServer();
    const ua = await signup('chaos_q');
    const a = await Client.connect(ua.token);
    a.send({ t: 'queue:join', d: { pool: 1_000 } });
    await a.next('queue:joined');

    await crashServer();
    await startServer();

    expect(await balanceOf(ua.token)).toBe(5_000);
    const c = await Client.connect(ua.token);
    const state = await c.next('session:state');
    expect(state.d).toMatchObject({ queuePool: null, activeMatch: null });
    c.ws.close();
    await crashServer();
  });
});
