# HANDOFF — Rock Paper Scissors (Real-time Wager)

> Written 2026-12-09. Read this first, then `context.md` (design), `tasks.md` (plan), `self-learning.md` (decisions and gotchas), `resources.md` (file index).

---

## 1. The goal

Build a **real-time, multiplayer, wager-based Rock Paper Scissors** web app, with fake currency for now and real money later.

Priorities, in order:
1. Clean, scalable, **server-authoritative** architecture: clients send intents only, and the server decides every outcome, timer and balance.
2. Low latency.
3. Money integrity: integer cents, a double-entry ledger, escrow when a match is created, idempotent settlement.
4. A UI that can be fully redesigned without touching core systems. The current UI is a minimal prototype.

**v1 scope:** accounts with a $50 signup bonus and an avatar, $5/$10/$15 matchmaking pools, public lobbies (up to 8 players, shareable `/lobby/:slug`) with 1v1 challenges, and 3–5 hearts with a 10 s round timer. **The immediate goal is to deploy v1** to Fly.io with a Supabase Postgres database.

---

## 2. Where things stand

**All code for v1 is built (Phases 0–6).** What's left is deployment, which is waiting on accounts only you can create.

| Phase | Status |
|---|---|
| 0 Foundation (monorepo, lint boundaries, schema, CI) | ✅ 2026-12-06 |
| 1 Accounts & Wallet | ✅ 2026-12-06 |
| 2 Game Core (pure engine, 100% branch coverage) | ✅ 2026-12-06 |
| 3 Real-time 1v1 via matchmaking | ✅ 2026-12-06 |
| 4 Resilience & integrity (settlement retries, crash recovery, ledger audit) | ✅ 2026-12-06 |
| 5 Public lobbies & challenges | ✅ 2026-12-06 |
| 6 Performance & polish | ✅ built · ⏳ **not deployed** |

**Verified:**
- Unit, property, concurrency (on PGlite), chaos (SIGKILL mid-match) and Playwright E2E tests. The last recorded Playwright run passed (`test-results/.last-run.json`). The suite was **not** re-run on 2026-12-09 when this handoff was written.
- Load test (local, PGlite): 1,000 sockets / 500 matches, round resolution p95 **3.8 ms** (target < 50 ms).
- Hand play-testing in the browser, including a dev-server restart mid-match.

**Not verified yet:**
- **CI has never run.** The code has never been pushed to GitHub. That means concurrency tests on real Postgres, the production smoke test and the Docker build have never run either.
- No real Supabase connection yet: TLS through the session pooler, and the pooler's connection limit vs `DATABASE_POOL_MAX` (10).
- No `fly deploy` yet. The Docker image has never been built (there's no Docker on this PC).

**⚠ Git state:** the project folder is **not its own repository.** `git rev-parse --show-toplevel` returns `C:/Users/Lorenzo`, so the repository covers the entire user profile (branch `lorenzo-dev`, zero commits). Nothing in the project is committed yet.

**Open questions** (in `self-learning.md`):
- Hearts for queue matches: fixed at 3 (recommended), or a separate pool per heart count?
- Disconnects: is it OK that timers keep running, so a disconnected player loses through timeouts and the AFK forfeit?
- Usernames: can they be changed? What length and character rules?
- Supabase region and Fly app name: both needed for `fly.toml`.

---

## 3. Files involved

**Project docs:** `context.md`, `tasks.md`, `self-learning.md`, `resources.md`, `DEPLOY.md`, this file.

**Deployment (the current focus):**
- `fly.toml`: `app = "rockpaperscissors"` and `primary_region = "iad"` are **placeholders**. Also `WEB_ORIGIN`. Exactly 1 machine, `rolling` strategy, migrations as `release_command`.
- `Dockerfile`, `.dockerignore`, `.env.example`
- `.github/workflows/ci.yml`, `deploy-fly.yml` (manual), `load-test.yml` (manual)
- `apps/server/src/config.ts`, `apps/server/src/db/client.ts` (Postgres/PGlite, CA-cert TLS), `apps/server/src/migrate.ts`
- `apps/server/drizzle/0000_init`, `0001_enable_rls.sql` (RLS on every table, for Supabase)
- `apps/server/scripts/build.mjs` (esbuild bundle), `apps/server/scripts/loadtest.ts`

**Core code:**
- `packages/shared/src/` (`constants.ts`, `protocol.ts`, `http.ts`): zod schemas shared by client and server
- `packages/game-core/src/match.ts`: the pure match engine
- `apps/server/src/services/`: `wallet.ts` (the only code that moves money), `match.ts`, `matchmaking.ts`, `lobby.ts`, `challenge.ts`, `ledger-invariants.ts`
- `apps/server/src/realtime/` (`gateway.ts`, `router.ts`), `apps/server/src/http/` (routes, `origin.ts`, `session.ts`, `errors.ts`)
- `apps/server/src/ops/`: metrics, alerts, maintenance jobs
- `packages/client-core/src/`: connection, stores, view-models, intents, cues
- `apps/web/src/`: screens, `renderers/battle/` (swap point for the visual overhaul), `skins/`, `theme/`, `dev/DevAccounts.tsx`
- `e2e/match.spec.ts`, `e2e/lobby.spec.ts`, `playwright.config.ts`

**Local data:** `apps/server/.data/pglite` (dev DB, git-ignored; delete it to reset).

---

## 4. What changed

There's no git history, so this is reconstructed from the docs and file timestamps.

- **2026-12-06, Phases 0–5:** the monorepo, schema, auth, wallet/ledger, pure game engine, WebSocket gateway, matchmaking, match service, crash recovery, settlement retries, money audit log, maintenance jobs, lobbies, challenges and the prototype UI. Each phase has tests and a "Done when" check in `tasks.md`.
- **2026-12-06, Phase 6:**
  - Load generator, Prometheus metrics, `/api/health` + `/api/ready`, graceful SIGTERM drain.
  - esbuild production bundle, Dockerfile, helmet with a strict CSP.
  - CI smoke test and Docker build check.
- **2026-12-06, hosting decisions:**
  - Fly.io chosen: added `fly.toml` and `deploy-fly.yml`.
  - Supabase chosen: added migration `0001_enable_rls`, verified TLS via `DATABASE_CA_CERT` (with `sslmode` stripped from the URL), a `DATABASE_POOL_MAX` setting and the Supabase steps in `DEPLOY.md`.
- **2026-12-06 evening, local two-player testing:**
  - `http/origin.ts` accepts any loopback origin (`*.localhost`, `127.0.0.1`, `[::1]`) **outside production only**.
  - Added "Play as dev_p1/p2/p3" buttons (`apps/web/src/dev/`), lazy-loaded behind `import.meta.env.DEV`.
  - CI fails if anything dev-only ends up in `apps/web/dist`.
  - Updated `gateway.test.ts`.
- **2026-12-07:** `resources.md` now links the Rock Paper Scissors Architecture Guide artifact.
- **2026-12-09:** added this `HANDOFF.md`. No code changes.
- **2026-12-09, rename:** the project's name changed from "Jack and Poy" to **Rock Paper Scissors** everywhere:
  - the UI title, docs, root package `rockpaperscissors`, Docker image and Fly app placeholder;
  - the package scope `@jnp/*` → `@rps/*`;
  - the env vars `JNP_*` → `RPS_*`;
  - the session cookie `jnp_session` → `rps_session` (existing local sessions are logged out once);
  - the metric names `jnp_*` → `rps_*`, the local/CI Postgres user and database `jnp` → `rps`, and the CSS animations.
  - The Architecture Guide artifact linked in `resources.md` was not changed and still says "Jack and Poy".

---

## 5. What failed + why — ⛔ DO NOT REPEAT

**Tooling / environment**
- ⛔ **Writing files with `node -e "…"` in a double-quoted bash string.** Bash ran the backticks in the content as command substitution, and two comments in `match.ts` silently lost words. → Use Write/Edit, or a quoted heredoc (`<<'EOF'`).
- ⛔ **Running pnpm from PowerShell 5.1.** It turns pnpm's stderr into error records, so successful runs look like failures. → Use Bash for pnpm.
- ⛔ **Bumping TypeScript to 7.** typescript-eslint 8.x only supports `<6.1`, so TS is pinned to `~6.0`.
- ⛔ **Importing argon2's `Algorithm` const enum.** It breaks under `verbatimModuleSyntax`. argon2id is the default, so leave it out.
- ⛔ **Using a bare `'http'` pattern in ESLint `no-restricted-imports`.** It also blocked the local `./http.ts` (gitignore-style matching). → Exact module names go in `paths`.
- ⛔ **Loosening an architecture lint rule to make code compile.** If a rule blocks you, the code is in the wrong layer.
- ⛔ **Assuming Docker or corepack exists.** There's no Docker on this PC (dev uses PGlite), and Node 26 has no corepack (pnpm is installed globally).

**Tests**
- ⛔ **Property tests that only compare the engine with itself.** They missed planted bugs like "a tie costs a heart". → Check against an independent hand-written oracle, and plant a bug to confirm a test fails.
- ⛔ **Unreachable fallbacks like `?? 0` in game-core.** Coverage is enforced at 100%, so CI fails. → Use an explicit guard plus a test.
- ⛔ **Waiting on `isInMatch()` in tests.** It turns true before `match:found` is sent. → Wait for the message.
- ⛔ **Calling a concurrency fix verified on PGlite.** PGlite runs one transaction at a time. → Only real Postgres (CI) proves it.

**Server / framework**
- ⛔ **Registering the session hook inside a Fastify plugin.** Hooks are encapsulated, so the lobby routes didn't see `request.user`. → The hook is app-wide in `http/session.ts`.
- ⛔ **Adding a second Fastify not-found handler.** There's one per scope; the SPA fallback lives in `errors.ts`.
- ⛔ **Treating `@fastify/static` v11 `setHeaders` as a raw `ServerResponse`.** It gets a Fastify reply (`res.header`).
- ⛔ **Letting `sslmode` URL params reach node-postgres along with a CA cert.** They silently replace verification. → `pgPoolConfig` strips them.

**Client / UI**
- ⛔ **Tying lobby presence to `LobbyScreen` mount/unmount.** It kicked both players out of the lobby when their match started. → Presence follows the URL (`App` → `lobby.enter/exit`).
- ⛔ **Showing the pot as "+$10".** Players read it as profit. → Distinguish pot, stake and net ("You won the $10 pot").

**Deployment rules (would break money/state)**
- ⛔ **Scaling to more than 1 Fly machine, or using a bluegreen/canary deploy,** before Redis exists. A booting machine voids or settles every active match, so matches still live on the other machine would be refunded.
- ⛔ **`sslmode=no-verify`, turning the Supabase Data API on, or adding a table without `.enableRLS()`.** Any of these exposes password hashes and wallets over PostgREST. `client.test.ts` fails if RLS is missing.
- ⛔ **Moving money outside `wallet.transaction()` / `postTxn`.** It breaks the audit log and the deadlock-safe lock order.
- ⛔ **Running `git add .` from the current repository root.** The root is `C:\Users\Lorenzo`, the whole user profile, so it would stage `NTUSER.DAT`, `AppData`, `.claude.json` and other private files.

---

## 6. The next step

**Get v1 deployed.** In order:

1. **You:** create the Supabase project.
   - Pick a region and turn the **Data API off**.
   - Copy the **session-pooler** connection string (port 5432, user `postgres.<ref>`).
   - Download the SSL certificate.
   - Follow `DEPLOY.md`.
2. **You:** install `flyctl`, run `fly auth login`, add billing, and pick an app name in the Fly region nearest the Supabase project (`DEPLOY.md` → Fly.io, steps 1–5).
3. **Tell Claude the region and the app name** (never passwords or connection strings). Claude then updates `app`, `primary_region` and `WEB_ORIGIN` in `fly.toml`.
4. **You** set the secrets with `fly secrets set` yourself: `DATABASE_URL`, `DATABASE_CA_CERT`, and the metrics token if wanted.
5. Run the first `fly deploy` (the first real Docker build, on Fly's remote builder). Then check `https://<app>.fly.dev`:
   - `/api/ready` returns 200.
   - Sign up shows $50.
   - Two browsers can play a match.
   - TLS works through the pooler and pool size 10 doesn't exceed the pooler's limit.
6. **Before pushing to GitHub:** run `git init` inside `C:\Users\Lorenzo\Documents\rockpaperscissors` so the project gets its own repository, separate from the profile-wide one. Then make the first commit, create the GitHub repository and push.
7. Wait for the first CI run to pass, then run the manual **Load test** workflow and compare against the 3.8 ms p95 baseline.

Also: answer the open questions in §2 (queue hearts, disconnect policy, usernames) when convenient. They don't block deployment.
