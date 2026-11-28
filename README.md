# PULSE: Real-Time Prediction Market Terminal

**Live demo → https://anish2804.github.io/pulse-prediction-market/**

PULSE is a trader-facing YES/NO prediction-market terminal: market discovery, market pages with a live order book, a trade ticket, and a portfolio with live P&L. It runs on a **fully working simulated exchange** (central limit order book + integer ledger) inside a Web Worker, with real BTC/ETH/SOL prices driving the crypto and Up/Down markets, and Solana wallet sign-in with verifiable Devnet receipts.

It was built to show the work described in YeNo's *Website Development* role ("market pages, portfolio, and the shared components underneath … speed, accessibility, and state that does not surprise people"), modelled on YeNo's publicly documented workflows.

> **Independent project.** Not affiliated with, endorsed by, or connected to YeNo. All trading uses simulated demo USDC; no real money moves. Non-crypto markets use fictional teams, places and companies.

---

## What to try (2 minutes)

1. **Markets → any card → Yes/No.** Quick trade in a dialog, priced from the live book.
2. **Open a market.** The order book, trade tape and chart update in real time. Click a price in the book to pre-fill a limit order. Keyboard: `B`/`S`, `Y`/`N`, `M`/`L`.
3. **Portfolio.** Overview, **Open** (resting limits), **Active** (live P&L, *Exit*), **Closed**, **Activity**: the same structure as YeNo's guide.
4. **Up/Down.** 5-minute BTC/ETH rounds with a countdown, opening price vs. live price, auto-settlement.
5. **System panel (⚙ or `` ` ``).** Add 1.5s latency, drop 20% of messages, or **go offline**. Watch the UI pause trading, then recover from a fresh snapshot. Crank simulation to *Stress* and watch the FPS counter.
6. **Wallet.** Connect any Wallet Standard Solana wallet (e.g. Phantom on Devnet), Sign-In With Solana, then *Record on Devnet* for a fill.

## Highlights

| Area | What's there |
|---|---|
| **Matching engine** | One YES-priced book per market; BUY YES × BUY NO **mints** a pair, SELL × SELL **burns** it, otherwise shares **transfer**. Price-time priority, maker-price execution, partial fills, IOC market orders, self-trade prevention, idempotent submission. |
| **Ledger** | Integer micro-USDC (no floats). Reservations before matching (no double spend). Invariants (money conserved; YES = NO = collateral/$1) are **property-tested** over 600 random order sequences. |
| **YeNo alignment** | Fee formula `shares × rate × p × (1−p)` with YeNo's published per-category maker/taker rates; $4–$50 order limits; dollar-amount market orders; Resolution tab; void → refund; Live, Up/Down, Leaderboard (profit & volume). |
| **Real-time** | WebSocket-style protocol: RPC + channel subscriptions with **snapshot + sequenced deltas**, gap detection → automatic resync, server-side coalescing (≤1 delta/channel/100 ms), ref-counted subscriptions. |
| **Predictable state** | Server state in TanStack Query, streaming state in per-key external stores, UI state in Zustand. Optimistic "Submitting…" rows and optimistic cancel with rollback. Slippage guard + "price moved" warning. Filters in the URL. One exchange per browser via Web Locks. |
| **Performance** | Exchange off the main thread; per-market subscriptions (one card re-renders, not the grid); chart updates bypass React; route + vendor code splitting (chart and Solana SDK lazy-loaded). |
| **Accessibility** | Native `<dialog>`, roving-tabindex toggles, live regions for fills, skip link, focus management on navigation, colour never the only signal, reduced-motion support. **axe: 0 serious/critical violations** on all audited pages. |
| **Wallet** | Wallet Standard discovery (no per-wallet adapters), server-issued SIWS nonce (5-min expiry, single use), Ed25519 verification, Devnet memo receipts verified on-chain (signer, program, memo, duplicates). |

## Measured results

All numbers come from files committed in [`docs/measurements/`](docs/measurements). See [PERFORMANCE.md](docs/PERFORMANCE.md) for method and caveats.

| Measurement | Result |
|---|---|
| Lighthouse desktop (Perf / A11y / Best practices / SEO) | **100 / 100 / 100 / 100** |
| Lighthouse mobile (simulated slow 4G, 4× CPU) | **87 / 100 / 100 / 100** |
| Cumulative Layout Shift, desktop: before → after fix | **0.958 → 0.038** |
| Initial JS (gzip -9): before → after moving the Solana SDK out of the entry chunk | **151.1 KB → 138.6 KB** |
| Rendering under *Stress* load, 4× CPU throttle, 10 s | **58.7 fps avg, p95 frame 16.8 ms, 0.7% frames > 33 ms** |
| Matching engine (Node 24, median of 7 rounds) | **≈160,000 orders/s** (6.2 µs/order) |

## Tests

| Suite | Count | Command |
|---|---|---|
| Unit + property-based + component (Vitest, RTL, fast-check) | 65 tests | `npm test` |
| End-to-end (Playwright, desktop + mobile, against the production build) | 19 tests | `npm run e2e` |
| Accessibility (axe-core inside Playwright, WCAG 2.1 AA) | 6 pages | part of `npm run e2e` |
| Benchmarks / rendering measurements | 2 | `npm run bench`, `npm run perf` |

CI runs typecheck, lint, unit tests with coverage, and E2E on every push, then deploys `main` to GitHub Pages.

## Run locally

```bash
npm ci
npm run dev          # http://localhost:5173  (add ?feed=sim to skip the live price feed)
npm run check        # typecheck + lint + unit tests
npx playwright install chromium && npm run e2e
```

Requires Node ≥ 22.22. On Windows, run Vitest from a path with an upper-case drive letter (`C:\…`); a lower-case `c:\` working directory makes Vitest load two copies of itself.

## Stack

React 19 · TypeScript (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) · Vite 8 · Tailwind CSS 4 · TanStack Query 5 · Zustand 5 · React Router 8 · TradingView Lightweight Charts 5 · @solana/kit 8 · Wallet Standard · @noble/curves · Vitest 5 · Testing Library · fast-check · Playwright · axe-core · GitHub Actions · GitHub Pages.

## Documentation

- [ARCHITECTURE.md](docs/ARCHITECTURE.md): modules, data flow, state model, diagrams
- [TRADING_ENGINE.md](docs/TRADING_ENGINE.md): matching rules, ledger, fees, settlement
- [DATA_MODEL.md](docs/DATA_MODEL.md): every entity, its fields, invariants, and how it would map to PostgreSQL
- [API.md](docs/API.md): wire protocol, RPC methods, channels, error codes
- [SECURITY.md](docs/SECURITY.md): threat model and controls
- [TESTING.md](docs/TESTING.md): what is tested and how
- [PERFORMANCE.md](docs/PERFORMANCE.md): techniques and measured before/after
- [ACCESSIBILITY.md](docs/ACCESSIBILITY.md): audit results and patterns
- [DEPLOYMENT.md](docs/DEPLOYMENT.md): CI/CD and hosting
- [YENO_ALIGNMENT.md](docs/YENO_ALIGNMENT.md): what's verified from YeNo's public pages vs. PULSE decisions
- [PROJECT_EXPLAINED.md](docs/PROJECT_EXPLAINED.md): beginner-friendly walkthrough
- [INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md): questions and answers about the design

## Scope and honesty notes

- **Frontend-first by design.** The "backend" (exchange, auth, receipt verification) runs in a Web Worker behind a WebSocket-shaped protocol, so the demo is fully functional with no server to host. Swapping the worker transport for a real WebSocket requires no UI changes ([ARCHITECTURE.md](docs/ARCHITECTURE.md#swapping-in-a-real-backend)). The trade-off: every browser has its own exchange; users don't trade with each other.
- **Simulated liquidity.** Bots (labelled) make markets and take liquidity. Price history before your first visit is synthetic.
- **Receipts are attestations, not settlement.** A Devnet memo commits to a trade's hash; no value moves on-chain.
- **Wallet flows were tested with a standards-compliant test wallet** in Playwright (real Ed25519 signatures, mocked Devnet RPC). They have not been exercised here with a physical Phantom install.
