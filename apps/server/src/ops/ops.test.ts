import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API, SESSION_COOKIE } from '@rps/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import type { DbHandle } from '../db/client';
import { createTestDb } from '../test/db';
import { createUser } from '../test/factories';
import { RecordingOutbox, waitFor } from '../test/outbox';
import { MatchService } from '../services/match';
import { MatchmakingService } from '../services/matchmaking';
import { WalletService } from '../services/wallet';
import { Metrics } from './metrics';

let handle: DbHandle;
beforeAll(async () => {
  handle = await createTestDb();
});
afterAll(() => handle.close());

const TOKEN = 'a-very-secret-metrics-token';

describe('Metrics registry', () => {
  it('renders counters, labelled gauges and histograms in Prometheus format', () => {
    const m = new Metrics();
    const c = m.counter('rps_things_total', 'Things');
    c.inc();
    c.inc(2, { kind: 'payout' });
    m.gauge('rps_pool', 'Per pool', () => ({ label: 'pool', values: { 500: 3 } }));
    const h = m.histogram('rps_latency_ms', 'Latency', [10, 100]);
    h.observe(5);
    h.observe(50);
    h.observe(500);
    const out = m.render();
    expect(out).toContain('# TYPE rps_things_total counter');
    expect(out).toContain('rps_things_total 1');
    expect(out).toContain('rps_things_total{kind="payout"} 2');
    expect(out).toContain('rps_pool{pool="500"} 3');
    expect(out).toContain('rps_latency_ms_bucket{le="10"} 1');
    expect(out).toContain('rps_latency_ms_bucket{le="100"} 2');
    expect(out).toContain('rps_latency_ms_bucket{le="+Inf"} 3');
    expect(out).toContain('rps_latency_ms_sum 555');
  });
});

describe('/api/metrics access', () => {
  it('is open in development', async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: 'test' }), { db: handle.db });
    const res = await app.inject({ method: 'GET', url: '/api/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('rps_matches_active 0');
    expect(res.body).toContain('rps_ws_connections 0');
    expect(res.body).toContain('nodejs_eventloop_delay_p99_ms');
    await app.close();
  });

  it('requires the bearer token when one is configured', async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: 'test', METRICS_TOKEN: TOKEN }), {
      db: handle.db,
    });
    expect((await app.inject({ method: 'GET', url: '/api/metrics' })).statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: 'Bearer nope' },
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });

  it('is disabled in production without a token', async () => {
    const app = await buildApp(
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://x@localhost/y',
        SERVE_WEB: 'false',
      }),
      { db: handle.db },
    );
    expect((await app.inject({ method: 'GET', url: '/api/metrics' })).statusCode).toBe(404);
    await app.close();
  });
});

describe('/api/ready', () => {
  it('is 503 until boot finishes, 200 when ready, 503 while draining', async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: 'test' }), { db: handle.db });
    expect((await app.inject({ method: 'GET', url: '/api/ready' })).json()).toEqual({
      status: 'starting',
    });
    app.readiness.ready = true;
    const ready = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(ready.statusCode).toBe(200);
    app.services.matches.startDraining();
    const draining = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(draining.statusCode).toBe(503);
    expect(draining.json()).toEqual({ status: 'draining' });
    await app.close();
  });
});

describe('graceful drain', () => {
  it('refuses new matches, empties queues, and lets live matches finish', async () => {
    const outbox = new RecordingOutbox();
    const wallet = new WalletService(handle.db);
    const matches = new MatchService(handle.db, wallet, outbox, {
      config: { introMs: 0, roundMs: 300, graceMs: 0, revealMs: 0 },
    });
    const mm = new MatchmakingService(matches, wallet, outbox, { throttleMs: 5 });
    const [a, b, c] = [
      await createUser(handle.db, wallet),
      await createUser(handle.db, wallet),
      await createUser(handle.db, wallet),
    ];
    const matchId = await matches.create({
      source: 'queue',
      wagerCents: 500,
      userIds: [a.id, b.id],
    });
    await mm.join(c.id, 1_000);

    matches.startDraining();
    mm.drain();

    expect(mm.poolOf(c.id)).toBeNull();
    expect(outbox.last(c.id, 'error')?.d.message).toMatch(/restarting/);
    expect(outbox.last(c.id, 'queue:left')?.d).toEqual({ pool: 1_000 });
    await expect(mm.join(c.id, 500)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(
      matches.create({ source: 'queue', wagerCents: 500, userIds: [c.id, a.id] }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // The live match keeps going: both idle → AFK forfeit after 3 rounds → settled normally.
    expect(await matches.waitForIdle(10_000)).toBe(0);
    expect(outbox.last(a.id, 'match:end')?.d).toMatchObject({ matchId, reason: 'forfeit_afk' });
    expect(await wallet.getBalance(a.id)).toBe(5_000);
    matches.shutdown();
    mm.shutdown();
  });
});

describe('serving the web app (production mode)', () => {
  let dist: string;
  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'rps-web-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Rock Paper Scissors</title>');
    writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
    process.env.WEB_DIST_DIR = dist;
  });
  afterAll(() => {
    delete process.env.WEB_DIST_DIR;
    rmSync(dist, { recursive: true, force: true });
  });

  it('serves the app, falls back to it for /lobby links, keeps API 404s as JSON, sets security headers', async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: 'test', SERVE_WEB: 'true' }), {
      db: handle.db,
    });

    const home = await app.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('Rock Paper Scissors');
    expect(home.headers['content-security-policy']).toContain("default-src 'self'");
    expect(home.headers['x-content-type-options']).toBe('nosniff');

    const lobby = await app.inject({ method: 'GET', url: '/lobby/abcd2345' });
    expect(lobby.statusCode).toBe(200);
    expect(lobby.body).toContain('Rock Paper Scissors');
    expect(lobby.headers['cache-control']).toBe('no-cache');

    const asset = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(asset.headers['cache-control']).toContain('immutable');

    const api404 = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(api404.statusCode).toBe(404);
    expect(api404.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } });

    // The API still works alongside the static files.
    const me = await app.inject({ method: 'GET', url: API.me, cookies: { [SESSION_COOKIE]: 'x' } });
    expect(me.statusCode).toBe(401);
    await app.close();
  });
});

describe('metrics after real activity', () => {
  it('counts matches, money txns and round latency', async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: 'test', AUTH_RATE_LIMIT_PER_MIN: '1000' }), {
      db: handle.db,
      matchConfig: { introMs: 0, roundMs: 300, graceMs: 0, revealMs: 0 },
    });
    const wallet = app.services.wallet;
    const [a, b] = [await createUser(handle.db, wallet), await createUser(handle.db, wallet)];
    await app.services.matches.create({ source: 'queue', wagerCents: 500, userIds: [a.id, b.id] });
    await waitFor(() => app.services.matches.activeCount === 0, 10_000);

    const out = (await app.inject({ method: 'GET', url: '/api/metrics' })).body;
    expect(out).toContain('rps_matches_started_total{source="queue"} 1');
    expect(out).toContain('rps_matches_settled_total{reason="forfeit_afk"} 1');
    expect(out).toMatch(/rps_money_txns_total\{kind="wager_hold"\} 1/);
    expect(out).toMatch(/rps_round_resolve_ms_count 3/);
    expect(out).toMatch(/rps_settle_ms_count 1/);
    await app.close();
  });
});
