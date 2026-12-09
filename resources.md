# Resources — Rock Paper Scissors (Real-time Wager)

> Index of every file and URL needed for this project.
> Format: `- [Name](path-or-url) — what it is / when to use it`

## Project files
- [context.md](context.md) — why, what, how: stack, architecture, DB schema, WS protocol, UI decoupling
- [tasks.md](tasks.md) — phased build plan (Phase 0–6) + backlog
- [self-learning.md](self-learning.md) — decisions, preferences, gotchas, open questions
- [resources.md](resources.md) — this index
- [HANDOFF.md](HANDOFF.md) — session handoff: goal, current state, what failed (do not repeat), next step

## Stack documentation
- [Node.js](https://nodejs.org/docs/latest/api/) — runtime
- [Fastify](https://fastify.dev/docs/latest/) — HTTP server
- [ws](https://github.com/websockets/ws) — WebSocket server/client
- [uWebSockets.js](https://github.com/uNetworking/uWebSockets.js) — possible faster transport (Phase 6)
- [zod](https://zod.dev/) — runtime schema validation
- [PostgreSQL](https://www.postgresql.org/docs/current/) — database (see: transactions, `SELECT … FOR UPDATE`, partial indexes)
- [Drizzle ORM](https://orm.drizzle.team/docs/overview) — typed SQL + migrations
- [pnpm workspaces](https://pnpm.io/workspaces) — monorepo
- [Vite](https://vite.dev/guide/) + [React](https://react.dev/) — prototype frontend
- [PixiJS](https://pixijs.com/) — future battle-scene renderer
- [Vitest](https://vitest.dev/) · [fast-check](https://fast-check.dev/) · [Playwright](https://playwright.dev/) · [k6 WebSockets](https://grafana.com/docs/k6/latest/using-k6/protocols/websockets/) — testing
- [Redis](https://redis.io/docs/latest/) — future multi-node queues/presence/pub-sub

## Security & money references
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) — argon2id settings
- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) — cookie sessions
- [OWASP WebSocket Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html) — origin checks, auth on upgrade, rate limits

## Learning
- [Rock Paper Scissors Architecture Guide](https://claude.ai/artifact/NUHVtRnQRTeUvWHDtTEeUo) — how the system works (diagrams) + an 11-stage learning path mapped to this repo's files

## Local testing
- Run: `pnpm dev` (project root) → http://localhost:5173. Stop: Ctrl+C. Local data: `apps/server/.data` (delete to reset)
- Two players in one browser: **http://p1.localhost:5173** and **http://p2.localhost:5173**, then click "Play as dev_p1 / dev_p2" ([apps/web/src/dev/DevAccounts.tsx](apps/web/src/dev/DevAccounts.tsx), dev builds only)

## Code map (Phase 0)
- [package.json](package.json) — root scripts: `dev`, `check`, `test`, `db:up`, `db:migrate`, `db:generate`
- [eslint.config.js](eslint.config.js) — lint + architecture-boundary rules
- [packages/shared/src/constants.ts](packages/shared/src/constants.ts) — all game/economy constants
- [packages/shared/src/protocol.ts](packages/shared/src/protocol.ts) — WebSocket message schemas
- [apps/server/src/db/schema.ts](apps/server/src/db/schema.ts) — database schema; migrations in `apps/server/drizzle/`
- [packages/game-core/src/match.ts](packages/game-core/src/match.ts) — the match engine (rules, timers-as-data, random card, AFK)
- [packages/game-core/src/match.property.test.ts](packages/game-core/src/match.property.test.ts) — engine invariants (fast-check)
- [apps/server/src/services/match.ts](apps/server/src/services/match.ts) — MatchService: escrow, engine, timers, settlement, crash recovery
- [apps/server/src/services/matchmaking.ts](apps/server/src/services/matchmaking.ts) — $5/$10/$15 pools
- [apps/server/src/realtime/gateway.ts](apps/server/src/realtime/gateway.ts) + [router.ts](apps/server/src/realtime/router.ts) — WebSocket gateway and message routing
- [apps/server/src/services/lobby.ts](apps/server/src/services/lobby.ts) + [challenge.ts](apps/server/src/services/challenge.ts) — lobbies (presence, host, directory) and 1v1 challenges
- [apps/web/src/screens/LobbyScreen.tsx](apps/web/src/screens/LobbyScreen.tsx) + [components/ChallengeDialogs.tsx](apps/web/src/components/ChallengeDialogs.tsx) — lobby UI and challenge form/modal
- [apps/web/src/router.ts](apps/web/src/router.ts) — `/` and `/lobby/:slug`
- [e2e/lobby.spec.ts](e2e/lobby.spec.ts) — lobby end-to-end test
- [fly.toml](fly.toml) + [.github/workflows/deploy-fly.yml](.github/workflows/deploy-fly.yml) — Fly.io config and manual deploy workflow
- [Fly.io docs](https://fly.io/docs/) · [fly.toml reference](https://fly.io/docs/reference/configuration/) · [Fly Managed Postgres](https://fly.io/docs/mpg/) — hosting
- [DEPLOY.md](DEPLOY.md) + [Dockerfile](Dockerfile) — how to deploy (env vars, health checks, graceful deploys, monitoring)
- [apps/server/scripts/loadtest.ts](apps/server/scripts/loadtest.ts) — load generator (`pnpm --filter @rps/server loadtest`)
- [apps/server/scripts/build.mjs](apps/server/scripts/build.mjs) — production bundle
- [apps/server/src/http/ops-routes.ts](apps/server/src/http/ops-routes.ts) + [ops/metrics.ts](apps/server/src/ops/metrics.ts) — `/api/ready`, `/api/metrics`
- [.github/workflows/load-test.yml](.github/workflows/load-test.yml) — manual load test on real Postgres
- [apps/server/src/ops/](apps/server/src/ops/) — alerts + maintenance jobs (ledger audit, session purge)
- [apps/server/src/chaos.test.ts](apps/server/src/chaos.test.ts) — kills the real server mid-match and checks recovery
- [packages/client-core/src/connection.ts](packages/client-core/src/connection.ts) — socket, reconnect, clock sync
- [packages/client-core/src/match.ts](packages/client-core/src/match.ts) + [view.ts](packages/client-core/src/view.ts) — match store, cues, `MatchView`
- [apps/web/src/renderers/battle/](apps/web/src/renderers/battle/) — `BattleRenderer` interface + DOM implementation (swap point for the visual overhaul)
- [e2e/match.spec.ts](e2e/match.spec.ts) + [playwright.config.ts](playwright.config.ts) — browser end-to-end tests (`pnpm e2e`)
- [packages/shared/src/http.ts](packages/shared/src/http.ts) — HTTP API routes + request/response schemas
- [apps/server/src/services/wallet.ts](apps/server/src/services/wallet.ts) — WalletService: the only code that moves money
- [apps/server/src/services/ledger-invariants.ts](apps/server/src/services/ledger-invariants.ts) — ledger audit
- [apps/server/src/http/auth-routes.ts](apps/server/src/http/auth-routes.ts) — signup/login/logout/me
- [apps/server/src/db/client.ts](apps/server/src/db/client.ts) — DB connection (Postgres or PGlite)
- [packages/client-core/src/session.ts](packages/client-core/src/session.ts) — session store + intents the UI calls
- [apps/web/src/skins/avatars.tsx](apps/web/src/skins/avatars.tsx) — avatar skin registry
- [apps/web/src/theme/tokens.css](apps/web/src/theme/tokens.css) + [ui.css](apps/web/src/theme/ui.css) — design tokens + prototype styles (visual overhaul starts here)
- [.github/workflows/ci.yml](.github/workflows/ci.yml) — CI pipeline
- [docker-compose.yml](docker-compose.yml) · [.env.example](.env.example) — local Postgres + env vars

## Design docs & assets
- TODO — wireframes, avatar/card art (path + license), sounds

## Tools & accounts
- TODO — hosting provider, managed Postgres, GitHub repo URL (no passwords or keys here)

## Inspiration
- TODO
