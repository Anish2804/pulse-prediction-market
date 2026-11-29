# Deployment and operations

## What is deployed

| Component | Where | Status |
|---|---|---|
| Demo-mode web app | GitHub Pages: https://anish2804.github.io/pulse-prediction-market/ | **Live**, deployed by CI from `main` |
| Multi-user server + PostgreSQL + server-mode web app | Docker / docker-compose | Verified in CI (build, health checks, smoke test). **Not publicly hosted**: that needs a host account (e.g. Render/Fly + managed PostgreSQL), which you configure. |

## CI/CD (`.github/workflows/ci.yml`)

```mermaid
flowchart LR
  push --> verify[verify: audit · typecheck · lint · 93 tests · build · 27 E2E]
  push --> postgres[postgres: server suite on PostgreSQL 17]
  push --> docker[docker: compose up --wait · smoke test]
  push --> secrets[secrets: gitleaks]
  verify & postgres & docker & secrets -->|main only| deploy[deploy: demo → GitHub Pages]
```

Workflows default to `contents: read`; only the deploy job gets `pages: write`. A Playwright report is uploaded when E2E fails. Dependabot opens weekly updates for npm, Actions and Docker images.

## Run the multi-user stack locally

```bash
# Real PostgreSQL in Docker
POSTGRES_PASSWORD=choose-one docker compose up --build
# web: http://localhost:8080   api/ws: http://localhost:8787 (healthz, readyz, metrics)

# Without Docker: embedded PostgreSQL (PGlite) persisted in ./.pglite
npm run server:dev
VITE_PULSE_SERVER_URL=ws://localhost:8787/ws npm run dev
```

## Configuration (server)

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `pglite:memory` | `postgres://…`, `pglite:memory` or `pglite:<dir>` |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | listen address |
| `PULSE_ALLOWED_ORIGINS` | `http://localhost:5173,http://localhost:4173` | browser origins for WebSocket, CORS and sign-in |
| `PULSE_FEED` | `auto` | `auto` = Coinbase public ticker with simulated fallback; `sim` = offline |
| `PULSE_SIM_TAKERS` | `1` | `0` = liquidity-only simulation: bots quote but never take |
| `PULSE_DEMO_CONTROLS` | `0` | `1` allows force-resolve/intensity RPCs (never in production) |
| `PULSE_SIGNUP_GRANT_USDC` | `1000` | demo USDC for new accounts |
| `PULSE_ORDER_BURST` / `PULSE_ORDER_PER_SECOND` | 12 / 6 | order rate limit per account |
| `PULSE_RPC_BURST` / `PULSE_RPC_PER_SECOND` | 120 / 60 | all-RPC rate limit |
| `PULSE_COMMIT_INTERVAL_MS` | 20 | group-commit window |
| `PULSE_CHECKPOINT_EVERY` | 5000 | commands between checkpoints |
| `PULSE_VERIFY_RECEIPTS` | `1` | verify receipts against Devnet RPC |
| `METRICS_TOKEN` | – | if set, `/metrics` requires `Authorization: Bearer` |
| `LOG_LEVEL` | `info` | debug · info · warn · error |

Client (build time): `VITE_PULSE_SERVER_URL` (unset = demo mode); `PULSE_BASE` for sub-path hosting. See [`.env.example`](../.env.example). No secret has a default.

## Observability

- **Logs:** one JSON object per line (`ts`, `level`, `msg`, fields). Every HTTP request is logged with `x-request-id` (accepted from the client or generated), method, path (no query string), status and duration. Sensitive keys are redacted.
- **Metrics (`/metrics`, Prometheus text):** RPC counts by method and result code; RPC, match, commit, flush and tick duration histograms; orders by outcome; trades; engine events; messages sent; sessions (total and signed in); commands per commit; commit failures; invalid client messages.
- **Health:** `/healthz` (process alive) and `/readyz` (database reachable and persistence healthy). The Docker health check uses `/readyz`.
- **In the browser:** the System panel shows connection state, resyncs, frame rate, messages per frame, worker tick time and session Web Vitals.

Example Prometheus scrape config:

```yaml
scrape_configs:
  - job_name: pulse
    metrics_path: /metrics
    authorization: { credentials: '<METRICS_TOKEN>' }
    static_configs: [{ targets: ['pulse-server:8787'] }]
```

No Grafana dashboard ships with the project: the metrics are real, but a dashboard nobody has used against real traffic would be decoration.

## Operations

- **Restart:** safe at any time. Graceful shutdown (SIGTERM) commits and checkpoints; a crash recovers from the command log.
- **Backups:** standard PostgreSQL backups. `commands` + `checkpoints` alone are sufficient to rebuild everything else.
- **Rollback (demo):** re-run the deploy job of an earlier commit, or `git revert` and push.
- **Schema changes:** add a new numbered file in `server/migrations/`; never edit an applied one (checksums are enforced).
