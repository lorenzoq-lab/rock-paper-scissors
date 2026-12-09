# Context — Jack and Poy (Real-time Wager RPS)

> The why, what and how of the project, plus the frameworks, processes and methodologies we follow.
> Status: **design approved pending open questions** (see `self-learning.md` → Open questions). No code yet.

---

## 1. Why
- **What it is:** A real-time, multiplayer, wager-based Rock Paper Scissors (Jack en Poy) web app.
- **Priorities, in order:**
  1. Clean, scalable, **server-authoritative** architecture
  2. Low latency
  3. Money integrity (it will handle real money later)
  4. UI that can be completely redesigned without touching core systems
- **The UI is a prototype for now.** It should be minimal and functional. Visuals, animations and graphics get overhauled later.

## 2. What

### Scope v1 (1v1 foundation)
- **Accounts:** username + password, login/logout, avatar (Circle / Triangle / Square), chosen at signup and editable in profile.
- **Economy:** fake currency, **$50 signup bonus**. Wagers are escrowed by the server, and all payouts are done by the server.
- **Public matchmaking:** three pools, **$5 / $10 / $15**, each with a live count of queued players, and automatic pairing into a 1v1 match.
- **Public lobbies:** up to **8 players**, a browsable directory with player counts, shareable URL (`/lobby/:slug`), live player list, and **1v1 challenge invites** with a custom wager that the other player accepts or declines.
- **Gameplay:**
  - Cards are Rock, Paper, Scissors. Hearts are configurable from **3 to 5** (default 3).
  - Each round has a **10 s** timer. If both players lock in early, the round resolves immediately.
  - A tie loses no hearts. The loser of a round loses 1 heart.
  - The first player to reach 0 hearts loses the match. **The winner takes the whole pot.**

### Later (the architecture must allow these, but they're not built yet)
- Tournament brackets
- Real-money payment gateways (deposits and withdrawals), KYC and age checks
- Private lobbies
- Horizontal scaling across several server nodes
- A full visual overhaul: animations, graphics, skins

---

## 3. How — Tech stack

| Layer | Choice | Why |
|---|---|---|
| Language | **TypeScript everywhere** | One set of message types and validation shared by client and server, so the two can't silently disagree |
| Monorepo | **pnpm workspaces** (+ Turborepo optional) | Shared packages without having to publish them |
| Backend HTTP | **Node.js 22 + Fastify** | Fast, low overhead, built-in schema validation; handles auth, profile and lobby directory |
| Real-time | **`ws`** (raw WebSockets) behind a `Transport` interface | Little overhead and no Socket.IO protocol on top. Can be swapped for **uWebSockets.js** later if load testing calls for it, with no change to game code |
| Validation | **zod** schemas in `packages/shared` | Every inbound WS/HTTP message is checked at runtime against the same schemas the types come from |
| Database | **PostgreSQL 15+**: **Supabase** in production, Postgres 16 in CI/Docker (PGlite in-process Postgres for dev without Docker and for tests) | ACID transactions, row locks and CHECK constraints, all needed for money. Holds the ledger and the match audit trail. Production requires real Postgres |
| DB access | **Drizzle ORM** (SQL-first) + migrations | Typed queries, raw SQL when needed (`FOR UPDATE`, conditional updates) |
| Ephemeral state | **In-memory in v1 → Redis later** | Queues, presence, lobbies and challenges sit behind interfaces. Redis (pub/sub + queues) is added for multiple nodes |
| Auth | **httpOnly session cookie** + `sessions` table (SHA-256 of the token), **argon2id** hashing (`@node-rs/argon2`), rate-limited, Origin-checked | The same cookie authenticates the WS upgrade. Sessions can be revoked, and nothing is readable by JS. HTTP routes: `POST /api/auth/signup\|login\|logout`, `GET\|PATCH /api/me`, `POST\|GET /api/lobbies`, `GET /api/lobbies/:slug` |
| Frontend | **Vite + React** for screens, **framework-agnostic `client-core`** for state | React is fast to prototype with. All logic lives outside it, so the renderer can change |
| Battle scene (later) | **PixiJS** (2D) or Three.js, plugged in as a renderer | Slots into a `BattleRenderer` interface, so game state code doesn't change |
| Testing | **Vitest** (+ fast-check property tests), **Playwright** E2E, **k6** WS load tests | The game engine is pure and fully unit-testable; money paths get concurrency tests |
| Local infra | **Docker Compose** (Postgres, later Redis) | One command to set up the dev environment |

**Latency note:** RPS messages are tiny, so latency comes almost entirely from the network and from timer fairness, not from throughput. That's why the plan uses server-side deadlines, client clock-offset estimation, and one persistent WS per client.

---

## 4. System architecture

```
apps/web (React UI — presentation ONLY)
   │  reads view-models, calls intents
   ▼
packages/client-core (no DOM, no React)
   ├─ connection/  WS client: reconnect w/ backoff, ping, clock-offset, typed send/receive
   ├─ stores/      session, wallet, matchmaking, lobby, match  (plain reducers + subscribe)
   ├─ selectors/   view-models (e.g. MatchView: hearts, secondsLeft, phase, canPick)
   ├─ intents/     joinQueue(), pickCard(), sendChallenge()...  (only way UI talks to server)
   └─ cues/        presentation-cue stream (roundRevealed, heartLost, matchWon) for animations
   ▲
   │  WebSocket (JSON envelope, zod-validated)   +   HTTP (auth/profile/lobby directory)
   ▼
apps/server
   ├─ http/        Fastify routes: /auth/*, /me, /lobbies (directory), /lobbies/:slug
   ├─ gateway/     WS upgrade (cookie auth), message routing, per-socket rate limit, one live socket per user
   ├─ services/
   │   ├─ WalletService      ledger, hold/payout/refund — the ONLY code that touches money
   │   ├─ MatchmakingService pools $5/$10/$15, pairing, live counts (throttled broadcast)
   │   ├─ LobbyService       create/join/leave, presence, directory
   │   ├─ ChallengeService   invites w/ TTL, accept/decline, balance pre-checks
   │   └─ MatchService       runs game-core engines, owns timers, persists rounds, settles
   └─ infra/       db (Drizzle), clock, id gen, logger, Transport + Store interfaces (memory | redis)
   ▲
packages/game-core (PURE — no I/O, no timers, no randomness except injected)
   └─ match engine: (state, event) → { state, effects }
packages/shared
   └─ zod schemas, message types, constants (pools, limits, defaults), error codes
```

### Realtime plumbing (built in Phase 3)
- **Services → `Outbox` → Gateway.** Services call `outbox.send(userId, msg)` / `broadcast(msg)` and never see a socket. The `Gateway` implements `Outbox`, and `realtime/router.ts` maps each validated client message to a service call.
- **Connection rules:**
  - Session cookie + Origin check at the upgrade.
  - One socket per user (close code 4001 = replaced, 4002 = logged out).
  - 4 KB frames, 20-message burst / 10 per second rate limit, 30 s heartbeat.
- **Match lifecycle:** `MatchmakingService` pairs → `MatchService.create` (one txn: match + seats + escrow) → engine steps → a timer per match at `resolveAt` → `match_rounds` rows → settlement txn (payout or refund + release seats) → `match:end` + `wallet:balance`.
- **Boot:** `recoverOnBoot()` voids every `active` match and refunds both stakes before the server listens.

### Server-authoritative rules
- **Clients send intents and nothing else.** The server decides every outcome, balance, timer and round result.
- **A player's card stays hidden until the round resolves.** Until then, the opponent is told only `opponent_locked: true`.
- **Timers live on the server.** Clients get `deadlineServerTs` and count down using a clock offset estimated from ping. The server resolves at the deadline plus a **~250 ms grace period** to allow for network latency.
- **A user can only be committed to one thing at a time:** one queue, *or* one pending challenge, *or* one active match. This is enforced in memory and by a DB unique index.
- **The game engine is pure.** `game-core` is a deterministic state machine. `MatchService` feeds it events (`pick`, `deadline_reached`) and executes the effects it returns (persist, broadcast, settle). This lets us unit-test every rule and later replay matches for disputes.

### Money integrity (built for real money from day 1)
- **Amounts are integer cents** (`bigint`), never floats.
- **Double-entry ledger.** Every transaction's entries sum to zero, and balances can always be rebuilt from the ledger.
  - Accounts: `user:<id>`, `escrow:<matchId>`, `house` (signup bonuses, future rake), and later `external:<gateway>`.
- **Escrow happens when a match is created, for both players in one DB transaction.** The debit is a conditional update: `UPDATE wallets SET balance = balance - $w WHERE user_id = $u AND balance >= $w`. If either player's update affects 0 rows, the whole transaction rolls back and the match is cancelled.
- **Idempotency keys** have a unique constraint, so a retry can never pay twice:
  - `signup:<userId>`
  - `hold:<matchId>`: one txn holds every player's stake
  - `settle:<matchId>`: **shared by payout and refund**, so a match is settled exactly once
- **Wallet rows are locked in a fixed (sorted) order** inside every txn, so concurrent holds can't deadlock.
- **Settlement** moves escrow to the winner in one transaction and marks the match `completed` in that same transaction.
- **Settlement:**
  1. When a match ends, the outcome (`winner_id`, `end_reason`) is written to the match row first.
  2. Then payout or refund runs in one money transaction. If it fails, it retries with capped backoff and raises an alert until it commits. Players stay in the match while their stake is in escrow.
- **Crash recovery:** at boot, before listening, for every match still `active` or `pending`:
  - **Outcome recorded:** settled as decided, so the winner is paid.
  - **No outcome:** voided, and both stakes are refunded.
  - Both cases are logged, and verified by real process-kill tests.
- **Audit:** money only moves inside `wallet.transaction()`, which writes one structured `money_audit` log line per committed txn.
- **Ledger audit:** runs on boot and every 5 min (txns sum to 0, wallet = ledger, no negative escrow). Any violation raises an alert (`ledger_invariant_violation`).
- **Balance is checked twice.** A soft check happens when a player joins a queue or sends or accepts a challenge, for good UX. The hard, authoritative check is the hold itself.

### Disconnects & timeouts
- **Timeout (no pick by the deadline):** the server **picks a random card** for that player and resolves the round normally. If both time out, both get random cards.
  - The random card comes from a crypto-secure RNG (`crypto.randomInt`) on the server and is passed into `game-core`, so the engine stays deterministic and testable.
  - **Both players are told** which cards were auto-picked: `match:round_result` carries `autoPicked: { me, opp }`, and the UI shows something like "Random card!" on that player's card.
  - The auto-pick is stored in `match_rounds` for audits and disputes.
- **AFK rule:** 3 auto-picks in a row forfeits the match. This stops an idle player from riding random cards, roughly a 1-in-3 chance per round, to a win.
  - The forfeit wins over hearts: if the AFK player's random card would have won the match that same round, they still lose.
  - If both players hit the limit in the same round, there's no winner and both stakes are refunded.
- **Round timeline** (in `game-core`): intro (1.5 s) → `opensAt` → 10 s → `deadline` → 250 ms grace → `resolveAt`, when the server fires the timeout. After each round there's a 2 s reveal pause before the next `opensAt`. Picks are accepted from `opensAt` to `resolveAt` and can't be changed once locked.
- **Disconnect:** the match keeps running and the timers keep ticking, so a disconnected player gets random cards and then hits the AFK forfeit. If they reconnect, `session:state` puts them straight back into the match screen.
- **Leaving the queue or a lobby, or disconnecting before the match starts,** removes the player from the pool or lobby. No money has moved yet at that point.

---

## 5. Database schema (PostgreSQL)

```sql
users            (id uuid pk, username citext unique, password_hash text, avatar avatar_enum
                  -- 'circle'|'triangle'|'square'
                  , created_at)
sessions         (id text pk, user_id fk, expires_at, created_at)
wallets          (user_id pk fk, balance_cents bigint not null check (balance_cents >= 0),
                  currency text default 'FAKE_USD', updated_at)

ledger_txns      (id uuid pk, kind txn_kind -- signup_bonus|wager_hold|payout|refund|(later) deposit|withdrawal|rake
                  , idempotency_key text unique, match_id fk null, created_at)
ledger_entries   (id bigserial pk, txn_id fk, account text -- 'user:<id>' | 'escrow:<matchId>' | 'house'
                  , amount_cents bigint -- signed; SUM per txn = 0
                  , created_at)

lobbies          (id uuid pk, slug text unique, host_id fk, max_players int default 8,
                  default_hearts int check (3..5) default 3, status lobby_status -- open|closed
                  , created_at)
                  -- live membership/presence = in-memory/Redis, not DB

matches          (id uuid pk, source match_source -- queue|lobby_challenge|(later) tournament
                  , lobby_id fk null, wager_cents bigint, pot_cents bigint, hearts int,
                  round_ms int default 10000, status match_status -- pending|active|completed|voided
                  , winner_id fk null, end_reason -- hearts|forfeit_afk|void_crash
                  , created_at, started_at, ended_at)
match_players    (match_id fk, user_id fk, seat smallint, hearts_left int, is_active bool,
                  primary key (match_id, user_id))
                  -- UNIQUE (user_id) WHERE is_active  → one active match per user
match_rounds     (match_id fk, round_no int, card_p1 card_enum, card_p2 card_enum,
                  auto_picked_p1 bool, auto_picked_p2 bool, loser_seat smallint null,
                  resolved_at, primary key (match_id, round_no))
```
**Future tables:** `tournaments`, `tournament_entries`, `tournament_matches` (each references `matches.id`); `payment_intents`; `kyc_profiles`. The ledger already handles new account types and txn kinds, so these slot in without changing it.

**Ephemeral (not in the DB):** queue membership, lobby presence, pending challenges (30 s TTL), socket↔user map.

---

## 6. WebSocket protocol

**Envelope:** `{ "t": "<type>", "rid"?: "<request id>", "d": { ...payload } }`. A reply to a request echoes its `rid`. An error is `{ t: "error", rid, d: { code, message } }`.

### Client → Server (intents)
| Type | Payload |
|---|---|
| `queue:join` | `{ pool: 500 \| 1000 \| 1500 }` (cents) |
| `queue:leave` | `{}` |
| `lobby:join` / `lobby:leave` | `{ slug }` / `{}` |
| `lobbies:subscribe` / `lobbies:unsubscribe` | `{}`: start/stop receiving `lobbies:directory` updates |
| `challenge:send` | `{ toUserId, wagerCents, hearts? }` |
| `challenge:respond` | `{ challengeId, accept: boolean }` |
| `challenge:cancel` | `{ challengeId }` |
| `match:pick` | `{ matchId, round, card: 'rock'\|'paper'\|'scissors' }` |
| `ping` | `{ clientTs }` |

### Server → Client (state & events)
| Type | Payload | When |
|---|---|---|
| `session:state` | `{ user, balanceCents, queuePool, lobbySlug, activeMatch }` (`activeMatch` includes `heartsMax`, `opensAt`/`deadline` and both lock flags, never a card) | When a socket connects or reconnects (snapshot for rehydrating the client), followed by `queue:counts` |
| `pong` | `{ clientTs, serverTs }` | Reply to `ping`, used for the clock offset |
| `queue:counts` | `{ 500: n, 1000: n, 1500: n }` | Broadcast at most every 500 ms when counts change |
| `queue:joined` / `queue:left` | `{ pool }` | |
| `lobby:state` | `{ slug, hostId, defaultHearts, maxPlayers, players: [{ ...player, inMatch }] }` | To every member on any change (join, leave, host change, match start/end). Always the full list |
| `lobby:left` | `{ slug, reason: 'left' \| 'closed' }` | You are no longer in that lobby |
| `challenge:sent` | `{ challengeId, to, wagerCents, hearts, expiresAt }` | To the challenger: delivered, waiting for an answer |
| `lobbies:directory` | `{ lobbies: [{ slug, host, count, max }] }` | To subscribers of the directory page |
| `challenge:received` | `{ challengeId, from, wagerCents, hearts, expiresAt }` | |
| `challenge:resolved` | `{ challengeId, outcome: accepted\|declined\|expired\|cancelled\|insufficient_funds }` | |
| `match:found` | `{ matchId, opponent, wagerCents, potCents, hearts, seat }` | After escrow succeeds |
| `match:round_start` | `{ round, opensAtServerTs, deadlineServerTs, hearts: {me, opp} }` | Picks are accepted from `opensAt`; before it the client shows the intro or the last reveal |
| `match:pick_ack` | `{ round }` | Your pick is locked |
| `match:opponent_locked` | `{ round }` | |
| `match:round_result` | `{ round, myCard, oppCard, autoPicked: {me, opp}, loser: me\|opp\|null, hearts }` | |
| `match:end` | `{ winner: me\|opp, reason, payoutCents, balanceCents }` | After settlement commits |
| `wallet:balance` | `{ balanceCents }` | Whenever the balance changes |

### Match flow (queue)
```
A,B queue:join(500) → MatchmakingService pairs → MatchService.create
  → WalletService.holdBoth (1 txn)  ── fail → cancel, re-queue the funded player, error to other
  → match:found (A,B) → ~1.5s intro → match:round_start(deadline)
  → A match:pick → pick_ack(A), opponent_locked(B)
  → B match:pick → both locked → resolve now (cancel timer)
     or deadline+grace → server auto-picks a random card for anyone not locked in → resolve
  → match:round_result → (hearts left?) next round_start : settle
  → WalletService.payout (1 txn, status=completed) → match:end + wallet:balance
```
For a lobby match, `challenge:send → challenge:received → challenge:respond(accept)` leads into the same `MatchService.create` path.

---

## 7. Decoupling the UI from game state

Goal: swap out the entire visual layer (React DOM → PixiJS scene, new art, animations) without touching `game-core`, `client-core` or the server.

1. **One-way data flow.** Server events go into `client-core` stores, then through selectors into **view-models**, which the UI renders. The UI never parses socket messages or computes game rules.
2. **Intents are the only way the UI talks to the system.** Components call `intents.pickCard('rock')`. They never touch the socket.
3. **View-models are plain data and contain no rendering decisions.** For example, `MatchView = { phase: 'picking'|'revealing'|'ended', round, secondsLeft, myHearts, oppHearts, myPick, oppLocked, canPick }`. Any renderer can consume them.
4. **Cues are kept separate from state.** `client-core` emits a **cue stream** (`roundRevealed{myCard, oppCard, autoPicked, loser}`, `heartLost{who}`, `matchWon`). The state is always up to date immediately. The renderer plays cues as an **animation queue** and may hold back the *visual* reveal, so animations never block or desync game state. If cues are dropped (for example a reconnect mid-animation), the renderer just snaps to the current state.
5. **The battle scene is a pluggable renderer** ([BattleRenderer.ts](apps/web/src/renderers/battle/BattleRenderer.ts)): `mount(el, host)`, `update(view: MatchView)` (called every animation frame with server-time-corrected data), `playCue(cue, payload)`, `unmount()`. Player input goes back through `host.pick(card)`. v1 is `DomBattleRenderer`. A PixiJS version implements the same interface, and swapping it is a one-line change in `renderers/battle/index.ts`.
6. **Asset and skin registry.** Avatars and cards are stored as IDs (`'circle'`, `'rock'`), and a `skins/` registry maps each ID to its visual. Re-skinning means changing the registry, not the data.
7. **Design tokens.** Colors, spacing and type are CSS variables in a single theme file, so a theme change doesn't touch components.

---

## 8. Frameworks, processes & methodologies
- **Phased delivery.** Each phase ends with a testable "done when" (see `tasks.md`).
- **Write the pure core first, then add I/O.** Game rules and money rules are unit-tested before any socket code exists.
- **Code layout:** pnpm monorepo, `apps/*` + `packages/*`. Dependencies go one way only: `shared` ← `game-core` ← `server` / `client-core` ← `web`.
- **Conventions:** TypeScript `strict`, ESLint + Prettier, zod at every trust boundary, money only in `WalletService`, no floats for money.
- **Git:** `main` = stable, feature branches off `lorenzo-dev`, conventional commit messages (`feat:`, `fix:`, `chore:`).
- **Testing:**
  - Unit tests for `game-core` and the wallet
  - Concurrency tests for double-spend (parallel holds against one balance)
  - Playwright E2E with two browser contexts playing a full match
  - k6 WS load test before any real-money work
- **Definition of done:**
  - Tests pass and types check
  - No game or money logic in UI components
  - Manually play-tested in two browsers
  - `tasks.md` and `self-learning.md` updated

## 9. Constraints & risks
- **Legal (before any real money):** wagering real money on games is regulated as gambling in most places. It will likely need licensing, KYC/AML, age verification and geo-blocking. Only fake currency is in scope until this is reviewed.
- **Deadline:** TODO
- **Team:** TODO
- **Hosting:** **Fly.io**: one always-on machine (shared-cpu-1x, 1 GB), database on **Supabase** (session pooler, TLS verified with `DATABASE_CA_CERT`, Data API off, RLS on every table) in the nearest region, `fly.toml` in the repo. Needs WebSockets + HTTPS, exactly 1 instance, and a graceful stop of ≥ 2 min. See [DEPLOY.md](DEPLOY.md).
- **Measured capacity (Phase 6, local, PGlite):** 1,000 sockets / 500 concurrent matches on one Node process; round resolution p95 3.8 ms (target < 50 ms).
- **Deploy model:** single Docker image; the server serves the API, `/ws` and the web app (one origin). `/api/health` = liveness, `/api/ready` = readiness. SIGTERM triggers a graceful drain.
