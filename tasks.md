# Tasks — Rock Paper Scissors (Real-time Wager)

> Phased build plan. Each phase ends in a **Done when** check that must pass before the next phase starts.
> Format: `- [ ] Task — notes`

## Now
- [x] ~~Pick a host~~ → **Fly.io** (2026-12-06); `fly.toml` + manual GitHub deploy workflow ready
- [x] ~~Database provider~~ → **Supabase**: RLS on all tables (migration `0001`), verified TLS via `DATABASE_CA_CERT`, pool size setting, Supabase steps in DEPLOY.md
- [x] Local two-player testing: `p1.localhost` / `p2.localhost` + one-click dev accounts (dev builds only) — 2026-12-06
- [ ] **You:** create the Supabase project (pick region, turn off Data API, copy session-pooler URL, download SSL cert)
- [ ] **You:** install `flyctl`, `fly auth login`, add billing, pick an app name in the matching Fly region → tell Claude both, so `fly.toml` gets updated → [DEPLOY.md → Fly.io](DEPLOY.md) steps 1–5
- [ ] First `fly deploy` (first real Docker build, on Fly's remote builder) + verify on `https://<app>.fly.dev`
- [ ] Push to GitHub to get the first CI run (first real-Postgres run of the concurrency tests, production smoke test and Docker build), then run the **Load test** workflow
- [ ] Remaining open questions in `self-learning.md` (hearts for queue matches, usernames)
- [ ] _(Optional)_ Install Docker Desktop to develop against real Postgres (`pnpm db:up`, `pnpm db:migrate`, set `DATABASE_URL`). Without it, dev uses PGlite.

---

## Phase 0 — Foundation ✅ 2026-12-06
- [x] Set up the pnpm monorepo: `apps/server`, `apps/web`, `packages/shared`, `packages/game-core`, `packages/client-core`
- [x] TypeScript strict, ESLint, Prettier, Vitest; one `pnpm dev` / `pnpm test` / `pnpm check` at the root
- [x] ESLint architecture-boundary rules (pure game-core, UI-free client-core, UI can't touch sockets/engine) — verified they fire
- [x] Docker Compose with Postgres; Drizzle schema for **all** tables + `0000_init` migration — verified on PGlite (constraints enforced)
- [x] `packages/shared`: constants, zod protocol schemas (all messages in context.md §6), error codes — 9 tests
- [x] `game-core`: `resolveCards`, injected `Rng` + `randomCard`; `client-core`: `createStore`, `getHealth`
- [x] CI (GitHub Actions): typecheck, lint, format, test, build, apply migrations to Postgres, migration-drift check
- **Done when:** `pnpm dev` starts an empty server and web app ✅ (checked in the browser), and CI is green ⏳ (no CI run until the code is on GitHub).

## Phase 1 — Accounts & Wallet ✅ 2026-12-06
- [x] ~~Migrations~~ (done in Phase 0 as part of the full schema)
- [x] `createDb`: one API, two drivers. `postgres://` uses node-postgres; `pglite:` uses in-process Postgres for dev without Docker and for tests
- [x] Test DB: fresh in-memory PGlite per test file, or real Postgres via `TEST_DATABASE_URL` (CI)
- [x] Signup / login / logout / `GET /api/me` / `PATCH /api/me` (avatar); argon2id; httpOnly SameSite=Lax cookie; tokens stored as SHA-256
- [x] Hardening: rate-limited auth (10/min/IP), Origin check on writes, timing-safe "unknown user", no session fixation, strict input schemas
- [x] `WalletService`: `openAccount` ($50 bonus), `holdWagers`, `payout`, `refund`, idempotency keys, one settlement per match, deadlock-safe lock order
- [x] Concurrency tests: 20 parallel holds, 10× replayed hold, opposite-order holds, payout vs refund race. All pass on PGlite (one transaction at a time); ⏳ real Postgres in CI
- [x] `checkLedgerInvariants`: txns sum to 0, wallet = ledger, no negative escrow; asserted before every wallet test
- [x] `client-core`: typed API client, session store + intents, `formatCents`; React binding `useStore`
- [x] Prototype UI: create account / log in tabs, avatar picker, profile with balance, logout; avatar skin registry
- **Done when:** a new user sees $50 ✅, the avatar can be changed ✅ (both checked in the browser), and all wallet tests pass ✅ (on PGlite; real Postgres ⏳ until CI runs).

## Phase 2 — Game Core (pure) ✅ 2026-12-06
- [x] `game-core` match engine: `step(state, event, rng) → { ok, state, effects } | { ok: false, reason }` ([match.ts](packages/game-core/src/match.ts))
- [x] Events: `start`, `pick`, `deadline`; effects: `round_started` (incl. `resolveAt` to schedule), `pick_locked`, `round_resolved`, `match_ended`
- [x] Rules: RPS resolution, tie = no loss, loss = −1 heart, hearts 3–5, early resolve when both lock in, picks can't be changed
- [x] Round timeline: intro → `opensAt` → 10 s → `deadline` → 250 ms grace → `resolveAt`; 2 s reveal pause between rounds
- [x] Timeout → random card (injected RNG), `autoPicked` per seat; 3 auto-picks in a row = AFK forfeit (wins over hearts); both AFK → no winner (refund)
- [x] Rejections for every invalid event (not started, over, wrong round, already picked, not open, too late, too early). A rejected event returns the same state object
- [x] 59 tests: 46 example tests + 5 fast-check properties (≈2,000 random matches with invariants checked after every step). Nine planted bugs all get caught
- [x] `forSeat` / `sideFor` helpers to build per-player `{ me, opp }` protocol messages
- **Done when:** 100% branch coverage ✅ (enforced in `vitest.config.ts`, so CI fails below 100%), no I/O ✅ (enforced by lint).

## Phase 3 — Real-time 1v1 via Matchmaking ✅ 2026-12-06
- [x] WS gateway: cookie auth + Origin check at upgrade, zod validation, 4 KB frame cap, token-bucket rate limit, one socket per user (new tab replaces old: close 4001), logout closes socket (4002), heartbeat, outbound schema check in dev
- [x] `session:state` snapshot + `queue:counts` on connect; reconnect mid-match restores the match (incl. lock states, never the opponent's card)
- [x] `MatchmakingService`: $5/$10/$15 FIFO pools, auto-pairing, switch pools, leave/disconnect, throttled counts; broke-at-pairing player is dropped and the opponent goes back to the front
- [x] `MatchService`: create = match + seats + escrow in one txn → engine → per-match timer at `resolveAt` → rounds persisted → payout/refund + release in one txn; crypto RNG for random cards
- [x] **Crash recovery pulled forward from Phase 4:** `recoverOnBoot()` voids active matches and refunds both stakes before the server listens. Without it, a dev restart would leave players stuck in a dead match
- [x] `client-core`: connection (reconnect with jittered backoff, ping clock sync, `serverNow()`), matchmaking + match stores (pure reducers), `selectMatchView`, intents, typed cue stream, `createRealtime` (socket follows login state)
- [x] UI: Quick-match panel (live counts, Play/Cancel, can't-afford disabled); `BattleRenderer` interface + `DomBattleRenderer` (hearts, countdown bar, lock/reveal, "Random card!" badge, result overlay); card + avatar skin registries
- [x] Playwright E2E (Edge locally, Chromium in CI): two browsers play a $5 match → $55/$45 ✅; timeout random-card badge seen by both ✅; B's browser frames contain no trace of A's card before the reveal ✅
- [x] Playtested by hand in the browser vs a scripted bot: queue → 5 rounds incl. 2 timeouts → won → $55
- **Done when:** two browsers queue, play and settle correctly ✅, and the opponent's card never shows up in network traffic before the round resolves ✅ (checked at server, protocol and browser level).

## Phase 4 — Resilience & Integrity Hardening ✅ 2026-12-06
- [x] ~~Reconnect mid-match~~, ~~disconnect → auto-picks + AFK forfeit~~, ~~DB one-active-match index~~ (done in Phase 3)
- [x] **Settlement can't strand money:** the outcome is written to the match row first, then payout/refund retries with capped backoff (0.5 s → 30 s) until it commits; alert on the 1st and every 10th failure. Players stay in the match (stake in escrow) until it settles
- [x] **Smarter crash recovery:** an interrupted match with a recorded outcome is *settled as decided* (the winner gets paid). Only undecided matches are voided and refunded
- [x] **Money audit log:** money can only move inside `wallet.transaction()` (`postTxn` refuses otherwise); one structured log line per committed txn (`channel: money_audit`), never for rollbacks or replays
- [x] **Maintenance jobs:** ledger audit on boot + every 5 min (alerts on any violation), expired-session purge hourly; job failures alert instead of crashing
- [x] **Alerts:** `alerts.alert(event, details)` → error log tagged `alert: <event>` (`settlement_failed`, `ledger_invariant_violation`, `maintenance_failed`); swap for Slack/PagerDuty later
- [x] **Chaos tests (real process):** SIGKILL the server mid-match → restart → both refunded, recovery logged, both can play again; second crash mid-match #2 → refunded; books audited straight from the DB; crash while queued moves no money
- [x] **UI:** "Connection lost — reconnecting…" banner on the battle screen; "Match interrupted — settled automatically" result instead of the battle silently vanishing; checked at 375 px (phone)
- [x] Verified live: restarted the dev server mid-match in the browser → banner → "Match interrupted, Balance $55" → server log: voided + refunded + "ledger balanced"
- **Done when:** every failure scenario on the list leaves the ledger balanced and nobody's balance wrong ✅ (DB failure during payout, crash before/after the outcome is decided, crash mid-play, crash while queued, out-of-ledger balance edits detected).

### Moved to later
- [ ] One commitment per user across queue XOR **challenge** XOR match → Phase 5 (challenges don't exist yet)
- [ ] Incremental ledger audit (the current one scans everything) → before the ledger gets large
- [ ] A real alert sink (Slack/PagerDuty) → with deployment (Phase 6)

## Phase 5 — Public Lobbies & Challenges ✅ 2026-12-06
- [x] `LobbyService`: create (`POST /api/lobbies`, one open lobby per host), join/leave over WS, max 8, presence in memory, one lobby per player, host passes to the longest-present member, empty lobby closes after 60 s grace, open lobbies reload on boot (links survive restarts), "in a match" badges
- [x] Lobby directory: `GET /api/lobbies` + live `lobbies:directory` push (throttled) to players browsing
- [x] Shareable `/lobby/:slug` links: open without an account → sign up/log in on that page → land in the lobby; unknown/closed lobby explains itself
- [x] `ChallengeService`: $1–$50 whole dollars, challenger picks 3–5 hearts (default = lobby setting), 30 s expiry, accept/decline/cancel, balance checks for UX, escrow via the same `MatchService.create`
- [x] One commitment per user: queue XOR pending challenge XOR match, enforced both ways; leaving the lobby or disconnecting cancels a pending challenge
- [x] Protocol: full `lobby:state` on every change (replaces joined/left events), `lobby:left`, `challenge:sent`
- [x] client-core: lobby store (re-joins after reconnect), challenge store, intents; web: tiny router, Lobbies panel, lobby screen, challenge form, incoming-challenge modal, outcome notices
- [x] Lobby presence follows the URL, not the screen, so players stay in the lobby during the match and return to it afterwards
- [x] Tests: 19 lobby/challenge service tests, lobby HTTP tests, client reducers/reconnect tests, Playwright: create → link → sign up via link → challenge $10/4♥ → accept → play → $60/$40 → back in lobby → decline → leave → host passes
- [x] Playtested in the browser against a scripted bot that joined by link and challenged me ($3, 4♥)
- **Done when:** a player opening a lobby link can join, be challenged, accept, play, and return to the lobby ✅ (Playwright + manual).

## Phase 6 — Performance & Polish (built ✅ 2026-12-06 · deploy ⏳ waiting on hosting choice)
- [x] Load generator (Node + `ws`, instead of a k6 binary download): `pnpm --filter @rps/server loadtest`. N bots sign up, connect, queue and play to the end; reports client latencies + server metrics
- [x] **Result, 1,000 sockets / 500 matches, local PGlite:** 500/500 matches, 3,079 rounds, 0 errors · round resolution p95 **3.8 ms** (p99 5.2) · pick→ack p95 3.4 ms · event-loop p99 23 ms · 460 MB RSS
- [x] Queue burst (1,000 joins at once) → match found p95 ~1 s on PGlite: pairing now starts matches concurrently (helps on real Postgres with a pool); test added
- [x] Decision: **keep `ws`** — the socket layer isn't the bottleneck (PGlite is, and it's dev-only)
- [x] Metrics: `GET /api/metrics` (Prometheus; Bearer token; off in production without one): matches active/started/settled, queue sizes, lobbies, sockets, WS messages by type, money txns by kind, round-resolve + settle histograms, memory, event-loop p99
- [x] Health: `/api/health` (liveness) + `/api/ready` (booted, DB reachable, not draining)
- [x] **Graceful deploys:** SIGTERM → ready=503, new matches refused, queues emptied, live matches play out (≤ `SHUTDOWN_GRACE_MS`), then exit; recovery covers the rest
- [x] Production build: esbuild server bundle + `dist/migrate.js`; server serves the web app (SPA fallback for `/lobby/*`, immutable asset caching); helmet security headers incl. strict CSP (checked in the browser: app + WebSocket work); `TRUST_PROXY`
- [x] `Dockerfile` (multi-stage, non-root, exec-form CMD for SIGTERM), `.dockerignore`, [DEPLOY.md](DEPLOY.md)
- [x] CI: production smoke test (bundle + real Postgres + 50 matches + metrics auth + graceful SIGTERM), Docker image build + start check, manual **Load test** workflow on real Postgres
- [x] Host chosen: Fly.io — [fly.toml](fly.toml) (1 always-on machine, rolling in-place deploy with drain, `/api/ready` check, migrations as release command), [deploy workflow](.github/workflows/deploy-fly.yml), [DEPLOY.md → Fly.io](DEPLOY.md)
- [ ] **Deploy v1** — waiting on your Fly account, billing and Postgres (DEPLOY.md → Fly.io, steps 1–5)
- [ ] Run the **Load test** workflow on GitHub (real Postgres numbers)
- **Done when:** p95 round resolution < 50 ms at target load ✅ (3.8 ms locally; CI real-Postgres run ⏳), and v1 is deployed ⏳.

---

## Later (backlog: architecture already allows these)
- [ ] Redis-backed queues, presence and pub/sub for multiple nodes (match pinned to one node)
- [ ] Tournament brackets (built on `matches`)
- [ ] Visual overhaul: PixiJS `BattleRenderer`, animations from the cue stream, skins registry
- [ ] Private lobbies
- [ ] **Legal review** (gambling licensing, KYC/AML, age checks, geo-blocking) → then payment gateways

## Blocked
- _none_

## Done
- [x] Create project context files — 2026-12-06
- [x] Draft stack, architecture, schema, WS protocol, phased plan (`context.md`) — 2026-12-06
- [x] Phase 0 — Foundation — 2026-12-06
- [x] Phase 1 — Accounts & Wallet — 2026-12-06
- [x] Phase 2 — Game Core — 2026-12-06
- [x] Phase 3 — Real-time 1v1 via Matchmaking — 2026-12-06
- [x] Phase 4 — Resilience & Integrity Hardening — 2026-12-06
- [x] Phase 5 — Public Lobbies & Challenges — 2026-12-06
