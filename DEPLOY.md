# Deploying Rock Paper Scissors

One container: the Node server serves the API, the WebSocket (`/ws`) **and** the built web app
from the same origin. You need **one Node instance + one PostgreSQL 15+ database** (Supabase in our case).

> ⚠ This build uses **fake currency only**. Do not connect real money (deposits, withdrawals)
> before a legal review — see `context.md` §9.

## Fly.io (chosen host)

The repo is ready for Fly: [`fly.toml`](fly.toml) configures **one always-on machine**, HTTPS,
WebSockets, the `/api/ready` health check, migrations as a `release_command`, and a deploy that
drains the old machine (up to 2 min) before starting the new one. Fly builds the Dockerfile on its
remote builder, so you don't need Docker locally.

**Steps only you can do** (account, billing, credentials), in PowerShell:

1. Install the Fly CLI (official installer), then open a new terminal:
   ```powershell
   iwr https://fly.io/install.ps1 -useb | iex
   ```
2. Sign in (opens your browser) and add a payment method in the Fly dashboard:
   ```powershell
   fly auth login
   ```
3. Pick a **globally unique app name** and a **region**. Edit `fly.toml`: `app`, `primary_region`
   and `WEB_ORIGIN = "https://<app>.fly.dev"`. Then create the app:
   ```powershell
   fly apps create <app>
   ```
4. **Database: Supabase** (chosen). We use Supabase only as a Postgres database (none of its
   Auth/Storage features).
   1. Create a project at [supabase.com](https://supabase.com) in the region **closest to your Fly
      region** (e.g. Supabase `us-east-1` ↔ Fly `iad`, `eu-central-1` ↔ `fra`). Every round result
      and payout writes to the DB, so cross-region would add latency to every round.
   2. **Turn off the Data API** (project settings → Data API / API settings): Supabase otherwise
      exposes the `public` schema over HTTP. Our migrations also enable row-level security on every
      table as a second lock, but nothing should be reachable there in the first place.
   3. Copy the **Session pooler** connection string (Connect → *Session pooler*, port **5432**). It
      looks like `postgres://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`.
      Use the session pooler, not the direct connection (IPv6-only on some plans) and not the
      transaction pooler (port 6543).
   4. Download the **SSL certificate** (database settings → SSL configuration), e.g. `prod-ca-2021.crt`.
   5. Store both as Fly secrets (encrypted; never commit them):
      ```powershell
      fly secrets set DATABASE_URL="postgres://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres"
      ```
      ```powershell
      fly secrets set DATABASE_CA_CERT="$(Get-Content .\prod-ca-2021.crt -Raw)"
      ```
      With `DATABASE_CA_CERT` set, the server and migrations use TLS **verified against Supabase's CA**.
   6. Free-tier notes: free projects **pause after a period of inactivity** (`/api/ready` would turn
      503) and have **no point-in-time backups**. Since the ledger holds balances, use a paid plan
      with backups before real players arrive.
5. A metrics token (optional, enables `/api/metrics`):
   ```powershell
   fly secrets set METRICS_TOKEN=$(-join ((48..57) + (97..122) | Get-Random -Count 40 | % { [char]$_ }))
   ```
6. Deploy (from the repo root). The first run builds remotely, runs migrations, and starts the machine:
   ```powershell
   fly deploy
   ```
7. Make sure there is exactly **one** machine, then check it:
   ```powershell
   fly scale count 1
   ```
   ```powershell
   fly status
   ```
   Open `https://<app>.fly.dev`. `fly logs` shows `"msg":"ready"` and `"ledger balanced"`.

**Later:**
- **Custom domain:** `fly certs add play.example.com`, then set `WEB_ORIGIN` to that URL and redeploy.
- **Deploy from GitHub:** create a token (`fly tokens create deploy`), save it as the repository secret
  `FLY_API_TOKEN`, then run the **Deploy to Fly.io** workflow (manual) on a green commit.

**Troubleshooting:**

| Symptom | Likely cause |
|---|---|
| Release fails at `node dist/migrate.js` | `DATABASE_URL` secret missing / wrong, or DB in another region and unreachable |
| `self-signed certificate in certificate chain` | `DATABASE_CA_CERT` not set (or not the Supabase CA): re-download it from Supabase and set the secret again. Don't switch to `sslmode=no-verify` |
| `Tenant or user not found` | The pooler username must be `postgres.<project-ref>`, not just `postgres` |
| `/api/ready` 503 after days of quiet | The Supabase free project paused. Restore it in the dashboard |
| Page loads but "Connecting…" forever / WS 403 | `WEB_ORIGIN` doesn't exactly match the URL in the browser |
| Health check failing after deploy | `fly logs`: `/api/ready` is 503 until boot recovery finishes or while the DB is unreachable |
| Players get "server is restarting" | A deploy is draining. Expected; they can play again once the new version is up |

## 1. What you need from a host

| Need | Why |
|---|---|
| A container host that supports **WebSockets** and **long-lived connections** | Matches run over `/ws` |
| **HTTPS** termination (any load balancer / platform proxy) | Secure cookies need HTTPS |
| **Managed PostgreSQL 15+** (backups on) | Ledger + accounts |
| Exactly **1 instance** for now | Queues, lobbies and live matches are in memory (multi-node = Redis, later) |
| Graceful stop: **SIGTERM, then ≥ 2 min** before SIGKILL | Lets live matches finish during a deploy |

Fly.io, Render, Railway, Google Cloud Run (min instances = max instances = 1, session affinity on,
request timeout 3600 s), or a small VM with Docker + Caddy all fit.

## 2. Environment variables

| Variable | Required | Example / default |
|---|---|---|
| `NODE_ENV` | yes | `production` (set by the image) |
| `DATABASE_URL` | yes | Supabase session pooler URL (see Fly.io step 4) |
| `DATABASE_CA_CERT` | with Supabase | PEM of the provider's CA: TLS verified against it |
| `DATABASE_POOL_MAX` | no | `10`: keep below your pooler's connection limit |
| `WEB_ORIGIN` | yes | `https://play.example.com`: the exact public URL (CSRF/WS origin check) |
| `TRUST_PROXY` | behind a proxy | `true`: real client IPs for rate limits |
| `PORT` / `HOST` | no | `3000` / `0.0.0.0` (set by the image) |
| `METRICS_TOKEN` | no | ≥ 16 random chars; enables `GET /api/metrics` (Bearer auth) |
| `SHUTDOWN_GRACE_MS` | no | `120000`: how long a deploy waits for live matches |
| `SESSION_TTL_DAYS` | no | `30` |
| `AUTH_RATE_LIMIT_PER_MIN` | no | `10` per IP for signup/login |
| `LOG_LEVEL` | no | `info` |

Never set `RPS_ROUND_MS` / `RPS_INTRO_MS` / `RPS_REVEAL_MS` in production (they're ignored there anyway).

## 3. Build and release

```sh
docker build -t rockpaperscissors .

# Every release, BEFORE starting the new version:
docker run --rm -e DATABASE_URL=... rockpaperscissors node dist/migrate.js

docker run -d -p 3000:3000 --env-file .env.production rockpaperscissors
```

Without Docker: `pnpm install && pnpm build`, then on the server
`pnpm --filter @rps/server migrate:prod` and `pnpm --filter @rps/server start:prod`.

## 4. Health checks

| Path | Use for | Returns |
|---|---|---|
| `/api/health` | liveness (restart if failing) | 200 while the process is up |
| `/api/ready` | readiness (send traffic?) | 200 when booted, DB reachable, not draining; else 503 |

## 5. What a deploy looks like

1. The platform sends **SIGTERM** to the old instance.
2. `/api/ready` turns 503; new matches and challenges are refused; queued players are told to retry.
3. Live matches **play to the end** (up to `SHUTDOWN_GRACE_MS`), then the process exits.
4. If anything was still live (or the process was killed), the next boot settles it: paid out if
   the winner was already decided, otherwise voided and both stakes refunded.

## 6. Monitoring

Scrape `GET /api/metrics` with `Authorization: Bearer $METRICS_TOKEN` (Prometheus format).

| Alert on | Metric / log |
|---|---|
| Money stuck or books unbalanced | log lines with `"alert":"settlement_failed"` or `"alert":"ledger_invariant_violation"` |
| Server overloaded | `nodejs_eventloop_delay_p99_ms` > 100 |
| Slow rounds | `rps_round_resolve_ms` p95 > 50 |

Money audit trail: log lines with `"channel":"money_audit"` (one per committed ledger txn).

## 7. Load test against a deployment

```sh
pnpm --filter @rps/server loadtest -- --base https://play.example.com --players 200 --metrics-token $METRICS_TOKEN
```
(Raise `AUTH_RATE_LIMIT_PER_MIN` temporarily: all bots sign up from one IP. Remove the bot accounts afterwards.)
