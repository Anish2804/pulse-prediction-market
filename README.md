# PULSE · Real-Time Prediction Market Trading Terminal

**Live demo → https://anish2804.github.io/pulse-prediction-market/** (demo mode: the exchange runs in your browser)

PULSE is a YES/NO prediction-market trading terminal: market discovery, market pages with a live order book and depth chart, a trade ticket that previews execution before you commit, and a portfolio with live P&L. Underneath is a matching engine with a double-entry, integer-only ledger, which runs in two hosts:

| | **Demo mode** (public site) | **Server mode** (multi-user) |
|---|---|---|
| Where the exchange runs | Web Worker in your browser | Node.js server |
| Who you trade with | Market-making and taker bots | Other signed-in users **and** bots |
| Persistence | IndexedDB in this browser | PostgreSQL (event-sourced command log + projections) |
| Transport | `postMessage`, WebSocket-shaped protocol | Real WebSocket, same protocol |
| Hosting | GitHub Pages (live) | Docker / docker-compose (not publicly hosted) |

> **Simulated trading.** Balances are demo USDC. No real money moves, nothing settles on-chain, and liquidity comes from labelled bots. Non-crypto markets use fictional teams, places and companies. Devnet memo "receipts" are attestations, not settlement.

## Try it (2 minutes)

1. **Markets → Yes/No on any card**: quick trade, priced from the live book.
2. **Open a market**: live order book, depth chart, trade tape and chart. Click a price in the book to pre-fill a limit order. Keyboard: `a` focuses the amount, `b`/`s`, `y`/`n`, `m`/`l`.
3. **Portfolio**: Open (edit = atomic cancel/replace), Active (details, exit), Closed, History, Activity.
4. **System panel (⚙)**: add latency, drop 20% of messages, or go offline, and watch the UI pause trading and recover from fresh snapshots. Switch the simulation to *Stress* and watch the frame rate.
5. **Wallet**: Wallet Standard Solana wallets (e.g. Phantom on Devnet): Sign-In With Solana, Devnet balance, optional memo receipt for a fill.

To run the **multi-user server** locally see [Run](#run).

## What is in it

| Area | Implementation |
|---|---|
| **Matching** | One YES-priced order book per market; BUY YES × BUY NO mints a pair, SELL × SELL burns one, otherwise shares transfer. Price-time priority, maker-price execution, partial fills, IOC market orders with a slippage guard, GTC limits, self-trade prevention, idempotent submission, **atomic cancel/replace**. |
| **Ledger** | Integer micro-USDC. Every balance change is a journaled transfer between ledger accounts (`cash`, `locked`, `collateral`, `world`, `clearing`). Reconciliation proves conservation, reservations, and YES = NO = collateral/$1. Deterministic: replaying the command log reproduces the state byte-for-byte. |
| **Server** | Node + `ws` + PostgreSQL. Commands, journal entries and projections commit in **one transaction per group commit**; RPCs are acknowledged only after commit; crash-only on commit failure; recovery = checkpoint + replay, verified by invariants at boot. Paginated REST, health/readiness, Prometheus metrics, structured logs. |
| **Real-time** | Snapshot + sequenced deltas, gap detection → resync, server-side coalescing (≤ 1 delta/channel/100 ms), frame-batched client, WebSocket reconnect with jittered backoff, heartbeats, schema-validated messages. |
| **Frontend** | React 19 + strict TypeScript. Server state in TanStack Query, streaming state in per-key external stores, UI state in Zustand, filters in the URL. Route and vendor code splitting. |
| **Security** | SIWS with server-built messages, single-use 5-minute nonces, Ed25519 verification; hashed session tokens; zod validation at every boundary; per-account rate limits; origin allowlists; CSP; on-chain receipt verification. See [SECURITY.md](docs/SECURITY.md). |
| **Accessibility** | axe: 0 serious/critical issues on 9 pages; keyboard-only order flow tested; native dialogs with managed focus; live regions. |

## Measured results

From files in [`docs/measurements/`](docs/measurements). Method and caveats are in [PERFORMANCE.md](docs/PERFORMANCE.md).

| Measurement | Result |
|---|---|
| Lighthouse desktop, median of 3 (Perf / A11y / BP / SEO) | **97 / 100 / 100 / 100**: LCP 0.70 s, TBT 143 ms, CLS 0.004 |
| Lighthouse mobile, median of 3 (slow 4G, 4× CPU) | **69 / 100 / 100 / 100**: LCP 2.94 s, **TBT 1,352 ms** (main known limitation), CLS 0 |
| Real-browser CLS, 5 fresh loads | **0.0025** (was up to 0.112 before the stable-order fix) |
| Initial JavaScript (gzip) | **142.2 KB** (chart, Solana SDK, zod and the WebSocket transport are lazy) |
| Market page under *Stress* load, 4× CPU throttle (median of 3) | **49 fps**, p95 frame 33 ms, 5.8% frames > 33 ms |
| Interaction latency (Event Timing, INP proxy) under the same load | p75 **80 ms**, p98 **200 ms** |
| Memory, 3 min at *Stress* | JS heap 6.1 → 8.1 MB peak → 7.1 MB after GC |
| Server order round trip over WebSocket incl. durable commit (PGlite) | p50 **36.8 ms**, p95 47.4 ms (sequential) |
| Engine: original vs journaled ledger, same machine | journaled ledger costs **0–28%** throughput (46k–77k vs 48k–107k orders/s) |

## Tests

| Suite | Count | Command |
|---|---|---|
| Unit, property-based, component, server integration (Vitest, fast-check, Testing Library, PGlite) | **92** | `npm test` |
| Server suite in CI against **PostgreSQL 17** (the 8 database integration tests use a fresh DB each) | 32 | CI job `postgres` |
| End-to-end (Playwright): demo, mobile, **multi-user server mode**, axe, keyboard-only, console hygiene | **27** | `npm run e2e` |
| Benchmarks / browser performance | 2 + 3 | `npm run bench`, `npm run perf` |

CI (GitHub Actions) runs dependency audit, typecheck, lint, all of the above, a Docker compose smoke test and a gitleaks secret scan, then deploys the demo to GitHub Pages.

## Run

```bash
npm ci

# Demo mode (exchange in the browser)
npm run dev                       # http://localhost:5173  (?feed=sim avoids the live price feed)

# Multi-user server, no Docker: embedded PostgreSQL (PGlite) on disk
npm run server:dev                # ws://localhost:8787/ws, http://localhost:8787/healthz
VITE_PULSE_SERVER_URL=ws://localhost:8787/ws npm run dev

# Multi-user server with real PostgreSQL in Docker
POSTGRES_PASSWORD=choose-one docker compose up --build   # web: http://localhost:8080

# Quality
npm run check                     # typecheck + lint + tests
npx playwright install chromium && npm run e2e
```

Requires Node ≥ 22.22. On Windows, run Vitest from a path with an upper-case drive letter (`C:\…`).

## Documentation

| Document | Contents |
|---|---|
| [ARCHITECTURE](docs/ARCHITECTURE.md) | modules, hosts, state model, data flow, diagrams |
| [TRADING_ENGINE](docs/TRADING_ENGINE.md) | matching rules, ledger, financial invariants, replace, settlement |
| [DATA_MODEL](docs/DATA_MODEL.md) | PostgreSQL schema, event sourcing, recovery |
| [API](docs/API.md) | WebSocket protocol, RPCs, channels, REST, errors |
| [SECURITY](docs/SECURITY.md) | threat model, controls, review findings |
| [TESTING](docs/TESTING.md) | strategy, suites, bugs the tests caught |
| [PERFORMANCE](docs/PERFORMANCE.md) | techniques and every measurement |
| [ACCESSIBILITY](docs/ACCESSIBILITY.md) | audit results and patterns |
| [DEPLOYMENT](docs/DEPLOYMENT.md) | CI/CD, Docker, configuration, operations |
| [PROJECT_EXPLAINED](docs/PROJECT_EXPLAINED.md) | beginner-friendly walkthrough |
| [INTERVIEW_GUIDE](docs/INTERVIEW_GUIDE.md) | design questions and answers |

## Known limitations

- **The public site is demo mode only.** The multi-user server is verified locally and in CI (PostgreSQL 17, Docker) but is not publicly hosted.
- **Mobile Total Blocking Time** (~1.35 s under Lighthouse's 4× CPU throttle) keeps mobile Performance at ~69. See [PERFORMANCE.md](docs/PERFORMANCE.md#known-limitations-and-next-steps).
- **One sequencer process.** The server is a single writer, by design. Horizontal scaling (partitioning markets across sequencers, Redis fan-out to gateways) is documented, not built.
- **Wallet flows** are tested with a standards-compliant test wallet (real Ed25519, mocked Devnet RPC), not with a physical Phantom install. Manual screen-reader testing has not been done.

MIT licensed.
