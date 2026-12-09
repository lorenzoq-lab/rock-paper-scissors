/**
 * Load generator: N bots sign up, connect over WebSocket, all queue for one pool at once, and
 * play every match to the end with human-like think times.
 *
 *   pnpm --filter @jnp/server loadtest -- --base http://127.0.0.1:3001 --players 1000
 *
 * Measures (client-observed, so they include network + the bot process's own delay):
 *   queue → match:found        matchmaking + escrow transaction
 *   pick → pick_ack            one intent round-trip
 *   resolve                    the round's deciding pick → match:round_result (the key metric)
 * Then scrapes /api/metrics for the server's own view (event-loop delay, server-side timings).
 *
 * The target server needs AUTH_RATE_LIMIT_PER_MIN raised (all bots sign up from one IP).
 */
import { parseArgs } from 'node:util';
import { WS_PATH, type ServerMessage } from '@jnp/shared';
import WebSocket from 'ws';

const { values: args } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:3001' },
    origin: { type: 'string' },
    players: { type: 'string', default: '1000' },
    pool: { type: 'string', default: '500' },
    'think-min': { type: 'string', default: '200' },
    'think-max': { type: 'string', default: '3000' },
    'signup-concurrency': { type: 'string', default: '25' },
    'timeout-s': { type: 'string', default: '300' },
    'metrics-token': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});

const BASE = args.base!;
const ORIGIN = args.origin ?? BASE.replace('127.0.0.1', 'localhost');
const N = Number(args.players) - (Number(args.players) % 2);
const POOL = Number(args.pool) as 500 | 1000 | 1500;
const THINK_MIN = Number(args['think-min']);
const THINK_MAX = Number(args['think-max']);
const WS_URL = `${BASE.replace(/^http/, 'ws')}${WS_PATH}`;
const CARDS = ['rock', 'paper', 'scissors'] as const;

// ── stats ────────────────────────────────────────────────────────────────
const samples = { queueToFound: [] as number[], pickAck: [] as number[], resolve: [] as number[] };
const counters = { found: 0, ended: 0, rounds: 0, errors: 0, closedEarly: 0 };
const errorKinds = new Map<string, number>();

function pct(xs: number[], p: number) {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}
const summary = (xs: number[]) => ({
  n: xs.length,
  p50: +pct(xs, 50).toFixed(1),
  p95: +pct(xs, 95).toFixed(1),
  p99: +pct(xs, 99).toFixed(1),
  max: +Math.max(...xs).toFixed(1),
});
const now = () => performance.now();

// ── helpers ──────────────────────────────────────────────────────────────
async function pLimit<T>(items: T[], limit: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

async function signup(i: number): Promise<string> {
  const username = `lt${Date.now().toString(36).slice(-5)}${i}`;
  const res = await fetch(`${BASE}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: `lt-pass-${username}`, avatar: 'circle' }),
  });
  if (res.status !== 201) throw new Error(`signup ${res.status}: ${await res.text()}`);
  return /jnp_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
}

class Bot {
  ws!: WebSocket;
  queuedAt = 0;
  pickSentAt = 0;
  oppLockedBeforeMyPick = false;
  done = false;
  offset = 0; // serverTime − localTime (ms), from one ping

  constructor(readonly token: string) {}

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(WS_URL, {
        headers: { cookie: `jnp_session=${this.token}`, origin: ORIGIN },
      });
      this.ws.on('message', (raw) => this.onMessage(JSON.parse(String(raw)) as ServerMessage));
      this.ws.once('open', () => {
        this.send({ t: 'ping', d: { clientTs: Date.now() } });
        resolve();
      });
      this.ws.once('error', reject);
      this.ws.on('close', () => {
        if (!this.done) counters.closedEarly++;
      });
    });
  }

  send(m: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  queue() {
    this.queuedAt = now();
    this.send({ t: 'queue:join', d: { pool: POOL } });
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case 'pong':
        this.offset = m.d.serverTs - (m.d.clientTs + Date.now()) / 2;
        break;
      case 'match:found':
        counters.found++;
        samples.queueToFound.push(now() - this.queuedAt);
        break;
      case 'match:round_start': {
        this.oppLockedBeforeMyPick = false;
        this.pickSentAt = 0;
        const opensIn = m.d.opensAtServerTs - (Date.now() + this.offset);
        const think = THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN);
        setTimeout(
          () => {
            this.pickSentAt = now();
            this.send({
              t: 'match:pick',
              d: {
                matchId: m.d.matchId,
                round: m.d.round,
                card: CARDS[Math.floor(Math.random() * 3)],
              },
            });
          },
          Math.max(0, opensIn) + think,
        );
        break;
      }
      case 'match:opponent_locked':
        if (!this.pickSentAt) this.oppLockedBeforeMyPick = true;
        break;
      case 'match:pick_ack':
        if (this.pickSentAt) samples.pickAck.push(now() - this.pickSentAt);
        break;
      case 'match:round_result':
        counters.rounds++;
        // I picked second → my pick decided the round: that's the resolution latency.
        if (this.oppLockedBeforeMyPick && this.pickSentAt && !m.d.autoPicked.me) {
          samples.resolve.push(now() - this.pickSentAt);
        }
        break;
      case 'match:end':
        counters.ended++;
        this.done = true;
        this.ws.close();
        break;
      case 'error':
        counters.errors++;
        errorKinds.set(m.d.code, (errorKinds.get(m.d.code) ?? 0) + 1);
        break;
    }
  }
}

// ── run ──────────────────────────────────────────────────────────────────
const log = (...a: unknown[]) => !args.json && console.log(...a);
log(`Load test → ${BASE}  players=${N}  pool=${POOL}  think=${THINK_MIN}-${THINK_MAX}ms`);

let t = now();
const tokens: string[] = new Array(N);
await pLimit([...Array(N).keys()], Number(args['signup-concurrency']), async (i) => {
  tokens[i] = await signup(i);
});
log(`  signed up ${N} players in ${((now() - t) / 1000).toFixed(1)}s`);

t = now();
const bots = tokens.map((tok) => new Bot(tok));
await pLimit(bots, 50, (b) => b.connect());
log(`  connected ${N} sockets in ${((now() - t) / 1000).toFixed(1)}s`);
await new Promise((r) => setTimeout(r, 500));

const runStart = now();
for (const b of bots) b.queue();

const deadline = Date.now() + Number(args['timeout-s']) * 1000;
let lastReport = 0;
while (counters.ended < N && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 250));
  if (Date.now() - lastReport > 5_000) {
    lastReport = Date.now();
    log(
      `  … matches found ${counters.found / 2}/${N / 2}, ended ${counters.ended / 2}, rounds ${counters.rounds / 2}`,
    );
  }
}
const runSecs = (now() - runStart) / 1000;

let serverMetrics: Record<string, number> = {};
try {
  const headers: Record<string, string> = args['metrics-token']
    ? { authorization: `Bearer ${args['metrics-token']}` }
    : {};
  const text = await (await fetch(`${BASE}/api/metrics`, { headers })).text();
  for (const line of text.split('\n')) {
    const m = /^([a-z0-9_]+(?:\{[^}]*\})?) ([0-9.e+-]+)$/.exec(line);
    if (m && /^(jnp_|nodejs_|process_)/.test(m[1]!)) serverMetrics[m[1]!] = Number(m[2]);
  }
} catch {
  serverMetrics = {};
}

/** Server-side p95 from a Prometheus histogram's buckets (upper bound of the p95 bucket). */
function histP95(name: string) {
  const count = serverMetrics[`${name}_count`] ?? 0;
  if (!count) return null;
  const buckets = Object.entries(serverMetrics)
    .filter(([k]) => k.startsWith(`${name}_bucket{le="`) && !k.includes('+Inf'))
    .map(([k, v]) => [Number(/le="([^"]+)"/.exec(k)![1]), v] as const)
    .sort((a, b) => a[0] - b[0]);
  return buckets.find(([, v]) => v >= count * 0.95)?.[0] ?? Infinity;
}

const result = {
  target: BASE,
  players: N,
  matches: N / 2,
  durationSec: +runSecs.toFixed(1),
  completedMatches: counters.ended / 2,
  roundsPlayed: counters.rounds / 2,
  errors: Object.fromEntries(errorKinds),
  socketsClosedEarly: counters.closedEarly,
  latencyMs: {
    queueToMatchFound: summary(samples.queueToFound),
    pickToAck: summary(samples.pickAck),
    roundResolution: summary(samples.resolve),
  },
  server: {
    roundResolveP95Ms_bucket: histP95('jnp_round_resolve_ms'),
    settleP95Ms_bucket: histP95('jnp_settle_ms'),
    eventLoopDelayP99Ms: serverMetrics['nodejs_eventloop_delay_p99_ms'],
    residentMemoryMB: serverMetrics['process_resident_memory_bytes']
      ? Math.round(serverMetrics['process_resident_memory_bytes'] / 1e6)
      : undefined,
  },
};

if (args.json) console.log(JSON.stringify(result, null, 2));
else {
  console.log('\nResults');
  console.log(JSON.stringify(result, null, 2));
}
for (const b of bots) b.ws.terminate();
process.exit(result.completedMatches === N / 2 && counters.closedEarly === 0 ? 0 : 1);
