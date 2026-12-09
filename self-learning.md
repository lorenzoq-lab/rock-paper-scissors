# Self Learning — Rock Paper Scissors (Real-time Wager)

> What Claude has learned during this project: decisions, gotchas, preferences and fixes,
> so future sessions don't repeat mistakes or re-ask settled questions.
> Claude appends here; you can edit or delete anything.

## How to use this file
- One entry per lesson, newest at the top of its section.
- Format: `- **YYYY-MM-DD — Short title:** what was learned. **Why / how to apply:** …`
- Keep it to things that aren't obvious from the code or git history.

## Decisions made
- **2026-12-06 — Database: Supabase** (your choice), used as plain Postgres only. Fly.io still runs the server. **How to apply:**
  - Connect via the **session pooler** (port 5432, user `postgres.<ref>`).
  - Set `DATABASE_CA_CERT` for verified TLS; never use `sslmode=no-verify`.
  - Keep the **Data API off**.
  - Every new table must call `.enableRLS()` (`client.test.ts` fails otherwise).
  - Put the Supabase project in the region nearest the Fly app.
- **2026-12-06 — Host: Fly.io** (your choice). The config uses exactly one always-on machine and a `rolling` deploy (in place: drain the old one, then start the new one), with migrations as the `release_command`. **Why:** live state is in memory, and boot recovery settles/voids every active match. A second machine (scale > 1, or a blue-green/canary deploy) would refund matches that are still being played on the other one. **How to apply:** never raise the machine count or change the deploy strategy until Redis-backed state exists.
- **2026-12-06 — Lobby challenges: $1–$50 in whole dollars; the challenger picks 3–5 hearts** (pre-filled with the lobby's default). ✅ Confirmed by you 2026-12-06.
- **2026-12-06 — Lobby rules** (proposed by Claude, ✅ confirmed by you 2026-12-06):
  - Host leaves → host passes to the longest-present member.
  - An empty lobby closes after 60 s (so a refresh doesn't kill it).
  - One open lobby per host (creating again returns the same lobby).
  - One lobby per player (joining another leaves the first).
  - Players stay in the lobby during a lobby match and return to it afterwards.
  - Only the challenger's balance is pre-checked when sending (checking the target's would leak whether they can afford it). The target's own check happens when they accept.
- **2026-12-06 — AFK forfeit beats hearts:** if a player reaches 3 auto-picks in a row in the same round their random card would have won the match, they still lose. **Why:** "3 auto-picks forfeits" should mean exactly that; an idle player must never win on luck. ✅ Confirmed by you 2026-12-06.
- **2026-12-06 — Both players AFK → no winner, both refunded** (`match_ended { winner: null, reason: 'forfeit_afk' }`). **Why:** neither player earned the pot, and the house takes no rake. ✅ Confirmed by you 2026-12-06.
- **2026-12-06 — 2 s reveal pause between rounds** (`ROUND_REVEAL_MS`). The next round's 10 s starts at `opensAt`, after the reveal, so players never lose time to the previous round's animation. Added `opensAtServerTs` to `match:round_start`.
- **2026-12-06 — Timeout = random card, announced to both players:** if a player doesn't lock in by the deadline, the server picks a random card for them (crypto RNG, injected into `game-core`). `match:round_result` sends `autoPicked: { me, opp }` so both players see it was random. 3 auto-picks in a row still forfeits the match. **Why:** you chose a random card over losing the round; the AFK forfeit keeps idle players from winning on luck. **How to apply:** store `auto_picked_p1/p2` in `match_rounds`; the UI must show the random-card notice for either player.
- **2026-12-06 — Server-authoritative everything:** clients send intents only, and the server decides outcomes, timers and balances. **Why:** this will handle real money. **How to apply:** never trust a client value except its intent; validate every message with zod.
- **2026-12-06 — Money is integer cents in a double-entry ledger, and only `WalletService` touches it.** **Why:** it can be audited, there's no float drift, and balances can be rebuilt from the ledger. **How to apply:** any new money flow (tournaments, deposits) gets a new txn kind and account type. Don't add balance columns anywhere else.
- **2026-12-06 — Escrow happens when the match is created, not when a player joins the queue.** Both holds go in one transaction with a conditional `balance >= wager` update. **Why:** no money is locked while waiting in a queue, and either both stakes are held or neither is.
- **2026-12-06 — UI is a renderer.** `client-core` owns state, view-models, intents and cues; React and later PixiJS only render. **Why:** the visuals will be overhauled. **How to apply:** no game or money logic in components, ever.
- **2026-12-06 — v1 runs on a single node with in-memory ephemeral state behind interfaces.** Redis comes later. **Why:** it's the fastest way to get a correct foundation, and swapping in Redis later doesn't change the services.

## Your preferences
- **2026-12-06 — Project context structure:** project context lives in `context.md`, `tasks.md`, `self-learning.md`, `resources.md`. **How to apply:** read these at the start of a session, and update tasks and learnings as work happens.
- **2026-12-06 — Plan before code:** you want the stack, architecture and phases agreed before any implementation. **How to apply:** propose the design and get approval at each phase boundary.
- **2026-12-06 — New to hosting/deployment:** you asked for step-by-step guidance for Supabase + Fly. **How to apply:** click-by-click steps with a "you should see…" check after each, and explain what each service is for. You run the commands that contain passwords yourself, so they never go into chat.
- **2026-12-06 — Priorities:** architecture quality and latency first, UI minimal and at prototype level.

## Technical gotchas & fixes
- **2026-12-09 — Demoing in Claude's built-in browser pane:** it blocks the app's JS on `p2.localhost` (`ERR_BLOCKED_BY_CLIENT`; the HTML/CSS load fine), so use `http://localhost:<port>` and `http://127.0.0.1:<port>` as the two players instead. Driving a match through screenshots is slower than a 10–15 s round, so picks often land after the deadline and turn into random cards (and an AFK forfeit). **How to apply:** to prove gameplay, run `pnpm e2e`; use the pane only to show it. `.claude/launch.json` → `built-server-demo` runs the production bundle (dev mode, `SERVE_WEB=true`, in-memory DB) on port 3201.
- **2026-12-06 — Two players in one browser (dev):** cookies ignore ports but are separate per hostname, so use `http://p1.localhost:5173` and `http://p2.localhost:5173`. The server accepts any loopback origin (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) **only outside production** (`http/origin.ts`); production stays exact-match. The login screen's "Play as dev_p1/p2/p3" buttons create-or-log-in local test accounts. They are lazy-loaded behind `import.meta.env.DEV`, and CI fails if anything dev-only appears in `apps/web/dist`.
- **2026-12-06 — Supabase auto-exposes the `public` schema over HTTP (PostgREST)** with a key that is public by design. Tables without RLS would leak password hashes and wallets. The fix is RLS on every table (migration `0001_enable_rls`) plus turning the Data API off. Our server connects as the table owner, so RLS doesn't restrict it.
- **2026-12-06 — node-postgres lets URL params override the `ssl` object.** With a CA cert, `pgPoolConfig` strips `sslmode` and related params from the URL, or verification against our CA would be silently replaced.
- **2026-12-06 — Not yet verified against a real Supabase project:** TLS verification through the session pooler, and the pooler's connection limit vs `DATABASE_POOL_MAX` (default 10). Check both on the first `fly deploy`.
- **2026-12-06 — Load test baseline (local, PGlite, 1,000 sockets / 500 matches):** round resolution p95 3.8 ms, pick→ack p95 3.4 ms, event-loop p99 ~23 ms, ~460 MB. PGlite runs in the server's thread, so it dominates the event-loop delay; real Postgres should be better. **How to apply:** re-run `pnpm --filter @rps/server loadtest` after any change to the match or wallet paths, and compare against these numbers.
- **2026-12-06 — Never write files through `node -e "…"` inside a double-quoted bash string if the content has backticks.** Bash runs them as command substitution: two comments in match.ts lost words this way. Use the Write/Edit tools, or a quoted heredoc (`<<'EOF'`).
- **2026-12-06 — Fastify allows one not-found handler per scope.** The SPA fallback (serve index.html for `/lobby/*`) therefore lives inside the app-wide handler in `errors.ts`, switched on by `config.serveWeb`.
- **2026-12-06 — `@fastify/static` v11's `setHeaders` gets a Fastify reply** (`res.header`), not a raw `ServerResponse`.
- **2026-12-06 — Bundle paths:** the server finds `drizzle/` and `apps/web/dist` from either `src/` or `dist/` by checking candidate paths (`MIGRATIONS_DIR` / `WEB_DIST_DIR` override). Workspace packages are bundled; all other dependencies stay external.
- **2026-12-06 — Production mode refuses PGlite**, so the production bundle can only be tested locally in development mode (`SERVE_WEB=true`). Real production mode is tested in CI against Postgres.
- **2026-12-06 — Lobby presence follows the route, not the screen.** `App` calls `lobby.enter(slug)` / `exit()` when the URL changes. The battle screen replaces the lobby screen during a match, so tying presence to `LobbyScreen` mount/unmount would kick both players out of the lobby the moment their match started.
- **2026-12-06 — Presence dies with the socket; the client re-joins.** The lobby store keeps `desiredSlug` and re-sends `lobby:join` on every `session:state` (that is, every reconnect).
- **2026-12-06 — Lobby state is always sent in full** (`lobby:state`, ≤ 8 players) instead of joined/left deltas: there's no ordering bug to have. Membership is only re-broadcast on change.
- **2026-12-06 — The session hook is app-wide** (`http/session.ts` → `request.user`). Fastify hooks registered inside a plugin are encapsulated, so the lobby routes didn't see the auth plugin's hook.
- **2026-12-06 — Matchmaking ↔ challenges are circular** (each checks the other's "busy" state). The fix is a late-bound `isBusy` callback passed into `MatchmakingService`. `MatchService.onStatusChange` tells lobbies when "in a match" badges change.
- **2026-12-06 — React StrictMode double-runs effects in dev** (enter → exit → enter). It's harmless: the server answers join/leave/join in order and the client ends up joined.
- **2026-12-06 — Money only moves inside `wallet.transaction()`.** `postTxn` throws if handed a plain `db.transaction` tx. **Why:** audit records are flushed after the commit, so the audit log can never contain a rolled-back transfer. **How to apply:** any new money flow (challenges, tournaments, deposits) wraps its DB work in `wallet.transaction`.
- **2026-12-06 — Record the outcome before paying it.** `settle()` writes `winner_id` + `end_reason` on the still-active match, then runs the payout transaction. Recovery reads that: outcome recorded → pay as decided; no outcome → void and refund. **How to apply:** any future settlement (tournament rounds) must also record intent first, or a crash refunds a winner.
- **2026-12-06 — Settlement retries forever (capped backoff), and players stay in the match meanwhile.** **Why:** their stakes are in escrow, so letting them re-queue would show a wrong balance. An alert fires on the 1st and every 10th failure.
- **2026-12-06 — Chaos tests spawn `node --import tsx src/index.ts`** with an on-disk PGlite dir (or `TEST_DATABASE_URL`) and SIGKILL it. PGlite survived repeated hard kills with no corruption. Each server start takes about 1 s locally.
- **2026-12-06 — The client turns "match vanished from the snapshot" into a `void_crash` result** ("Match interrupted"), so a player never silently loses the battle screen.
- **2026-12-06 — Services never touch sockets; they send through `Outbox`.** The WebSocket `Gateway` implements it, and tests use `RecordingOutbox` (`apps/server/src/test/outbox.ts`). **How to apply:** new realtime features add a service that takes an `Outbox` and a case in `realtime/router.ts`. Never `import 'ws'` in a service.
- **2026-12-06 — MatchService ordering rule:** engine `step()` runs synchronously when an event arrives (arrival order = play order), and its effects (DB writes and messages) run on a per-match promise chain (`live.work`). Use `service.idle()` in tests to wait for them.
- **2026-12-06 — `isInMatch()` turns true before `match:found` is sent** (players are reserved synchronously while the escrow transaction runs). In tests, wait for the message, not the flag.
- **2026-12-06 — Crash recovery is needed in dev too:** `tsx watch` restarts the server on every save. Without `recoverOnBoot()`, the DB partial unique index would block anyone caught mid-match from ever playing again.
- **2026-12-06 — WS close codes:** 4001 = replaced by a newer tab, 4002 = logged out, 1008 = flood. The client does not reconnect on these. Any other close triggers a reconnect with jittered backoff (0.5 s → 8 s).
- **2026-12-06 — Dev/E2E timing knobs:** `RPS_ROUND_MS`, `RPS_INTRO_MS`, `RPS_REVEAL_MS`, ignored in production. The E2E tests use a 3 s round. `RPS_SERVER_URL` points Vite's proxy at another server.
- **2026-12-06 — Playwright runs locally in installed Edge (`channel: 'msedge'`), so no browser download is needed.** CI installs Chromium. E2E uses ports 3101/5174 and an in-memory DB, so it never touches dev data.
- **2026-12-06 — Result screen wording:** "+$10" read as profit when it was the pot (the net gain is +$5). It now says "You won the $10 pot". **How to apply:** in money UI, distinguish pot, stake and net.
- **2026-12-06 — Property tests need an independent oracle.** The first version only checked that the engine agreed with itself, and missed planted bugs like "a tie costs a heart". The fix was to check RPS outcomes against a hand-written loser table and to check every accepted pick against its window. **How to apply:** when adding an engine rule, plant a bug (sed in a backup copy) and confirm a property test fails before trusting it.
- **2026-12-06 — The engine uses seats `p1`/`p2`, the protocol uses `{ me, opp }` and seat `1 | 2`.** Convert only at the MatchService boundary with `forSeat` / `sideFor`.
- **2026-12-06 — game-core coverage is enforced at 100%** (`packages/game-core/vitest.config.ts`). An unreachable fallback (like `?? 0`) fails CI, so replace it with an explicit guard and a test.
- **2026-12-06 — PGlite is the no-Docker fallback for dev and tests.** Dev uses `pglite:.data/pglite`, which auto-migrates on boot; tests use `pglite:memory`. Production refuses anything but `postgres://`. **Caveat:** PGlite runs transactions one at a time, so concurrency tests only *prove* lock behaviour on real Postgres. CI sets `TEST_DATABASE_URL` for that. **How to apply:** don't call a concurrency fix verified until CI (or a real Postgres) passes.
- **2026-12-06 — Wallet idempotency keys:** `signup:<userId>`, `hold:<matchId>` (one txn holds every player's stake), `settle:<matchId>` (payout and refund share it, so a match settles once). **Why:** a match can't be paid and refunded, and a retry can't apply twice.
- **2026-12-06 — Wallet rows are updated in sorted account order** inside `postTxn`. **Why:** two holds locking A→B and B→A would deadlock. **How to apply:** any new multi-wallet operation must go through `postTxn`.
- **2026-12-06 — Drizzle raw SQL across drivers:** `db.execute()` has a driver-specific result type. Use `queryRows<T>(exec, sql\`…\`)` from `db/client.ts`.
- **2026-12-06 — `@node-rs/argon2` `Algorithm` is a const enum** and breaks under `verbatimModuleSyntax`. argon2id is the default, so omit it (a test asserts the `$argon2id$` prefix).
- **2026-12-06 — ESLint `no-restricted-imports` patterns use gitignore matching:** a bare `'http'` pattern also blocked the local `./http.ts`. Exact module names go in `paths`; only `node:*` stays in `patterns`.
- **2026-12-06 — Expected console 401s:** the logged-out `/api/me` check shows as a red 401 in the browser console. This is harmless. If it's annoying, change `/api/me` to return `200 { user: null }`.
- **2026-12-06 — TypeScript pinned to ~6.0:** TypeScript 7 (the native Go port) is `latest`, but typescript-eslint 8.x only supports `<6.1`. **How to apply:** don't bump TypeScript to 7 until typescript-eslint supports it (`pnpm peers check`).
- **2026-12-06 — pnpm 12 build approvals:** pnpm blocks install scripts by default. Approved packages go under `allowBuilds:` in `pnpm-workspace.yaml` (`pnpm approve-builds <pkg> -y`). esbuild is approved. **How to apply:** argon2 (Phase 1) will need the same.
- **2026-12-06 — Node 26 has no corepack:** pnpm was installed globally with `npm i -g --allow-scripts=pnpm pnpm`. The version is pinned in the root `packageManager` field for CI.
- **2026-12-06 — No Docker on this machine** (checked again in Phase 1). PGlite is now built into the project (see the entry above).
- **2026-12-06 — Use Bash, not PowerShell, for pnpm commands:** PowerShell 5.1 turns pnpm's stderr output into error records, which makes successful runs look like failures.
- **2026-12-06 — Workspace packages export TS source** (`"exports": "./src/index.ts"`); the server runs with `tsx`, the web app with Vite. There's no server build step yet. **How to apply:** add a bundler (e.g. tsdown/esbuild) for the server in Phase 6 deployment.
- **2026-12-06 — Architecture boundaries are lint rules** in `eslint.config.js` (game-core: no I/O, `Math.random`, `Date.now` or timers; client-core: no React; web: no `WebSocket` and no game-core import). **How to apply:** if a rule blocks you, the code is in the wrong layer. Move the code, don't loosen the rule.

## Open questions (need your answer)
1. ~~Round timeout~~ — decided: random card (see Decisions).
2. **Hearts for queue matches:** fixed at 3 (recommended), or a separate pool per heart count?
3. ~~Lobby challenge limits~~ — decided: $1–$50 whole dollars, challenger picks 3–5 hearts.
4. ~~Lobby rules~~ — confirmed 2026-12-06.
5. **Disconnect policy:** is it OK that timers keep running, so a disconnected player loses by timeouts with a 3-timeout AFK forfeit?
6. **Usernames:** can they be changed? Rules on length and characters?
7. ~~Hosting target~~ — Fly.io. Still open: deadline and team size.
8. ~~Postgres provider~~ — Supabase. Still needed: the **Supabase region** and the **Fly app name**, so `fly.toml` can be set.
