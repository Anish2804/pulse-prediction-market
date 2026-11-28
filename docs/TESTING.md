# Testing

| Layer | Tool | Files | What it proves |
|---|---|---|---|
| Engine unit | Vitest | `src/engine/exchange.test.ts` (25) | fees; resting, mint, burn, transfer; maker/taker fees; price improvement; price-time priority + self-trade prevention; partial fills; average cost & realized P&L; market BUY budget incl. fees; `NO_LIQUIDITY` leaves state untouched; `PRICE_MOVED`; IOC remainder; $4/$50 limits; invalid price/size; insufficient balance; **no double spend**; no double sell; **idempotency**; closed market; cancel releases funds; **cancel-after-fill race**; forbidden cancel; resolution payouts; void refunds conserve money |
| Engine properties | fast-check | `src/engine/exchange.property.test.ts` (2 × 400/200 runs) | after **every step** of random order flows (limit, market buy/sell, cancel, 4 accounts): money conserved, no negative balances, locked = reservations, YES = NO = collateral/$1; and after resolution/void |
| Server | Vitest | `src/server/server.test.ts` (15) | catalog boots with liquidity; **1 simulated hour** of bots/rounds/matches with invariants checked every 5 min; snapshot then strictly sequential deltas; one delta per channel per flush; RPC order → account delta; rate limiting; SIWS valid / **replay** / tampered message / wrong key / **expired nonce**; receipts verified / memo mismatch / wrong signer / duplicate / no session; feed price parsing |
| Simulator | Vitest | `src/sim/simulator.test.ts` (2) | crypto markets and Up/Down rounds wait for a real price; a live↔simulated source switch voids affected markets and opens replacements |
| Client | Vitest | `src/client/*.test.ts` (12) | snapshot + deltas; **gap → resync**; duplicate deltas ignored; ref-counted subscriptions; typed RPC errors; **offline fails RPCs, reconnect resyncs all channels**; 100 messages → 1 drain; portfolio merge (open → history, totals, dedupe, referential stability); NO-perspective book |
| Components | Testing Library | `src/features/trade/*.test.ts(x)` (9) | quote walks levels, NO priced from bids, limit split, limits, **preview equals engine charge**; ticket shows live prices, blocks < $4, book-click pre-fills a limit, sends **exactly one** idempotent `placeOrder` with the slippage guard |
| End-to-end | Playwright (desktop + Pixel 7) | `e2e/*.spec.ts` (19) | discovery, filters and URL state, `/` shortcut; market page book/tape/chart/resolution; **market buy → confirm → fill → portfolio**; limit rests → Open → cancel; validation; quick trade; **offline → paused → reconnect → resync**; **reload keeps state**; deep link in a fresh session shows a live price; mobile layout without horizontal scroll; **wallet connect → Devnet balance → SIWS**; **trade → Devnet receipt verified** |
| Accessibility | axe-core in Playwright | `e2e/trading.spec.ts` | WCAG 2.1 A/AA, **no serious or critical violations** on Home, Portfolio, Up/Down, Wallet, About, Market |
| Performance | Playwright + CDP, Vitest | `e2e/perf.spec.ts`, `src/engine/exchange.bench.ts` | rendering under stress with 4× CPU throttle; engine throughput (see [PERFORMANCE.md](PERFORMANCE.md)) |

## Running

```bash
npm test               # unit + property + component (65 tests)
npm run test:coverage  # with V8 coverage
npm run e2e            # builds production bundle, serves it, runs 19 Playwright tests
npm run bench          # engine throughput → docs/measurements/engine-throughput.json
npm run perf           # rendering under load → docs/measurements/frame-batching.json
```

E2E runs with `?feed=sim` so they need no network and are deterministic. The wallet tests register a **real Wallet Standard wallet** in the page (WebCrypto Ed25519 keys, standard `register-wallet` events) and intercept Devnet RPC (`getBalance`, `getLatestBlockhash`, `getTransaction`) for both the page and the worker. Every PULSE code path runs; only the chain is mocked.

## Bugs the tests caught while building

- A trade-ticket test showed a market order was disabled before the server's `ready` handshake. That was correct behaviour; the test was updated.
- axe found real contrast failures (faint text 3.6–4.1:1, accent badge 4.16:1, white on accent 3.67:1), visible-label/accessible-name mismatches on card buttons, a colour-only link, and a `role="img"` wrapping focusable chart internals. All were fixed in code.
- The persistence E2E (reload right after an order) exposed that user actions waited up to 2 s to persist. Fixed: user mutations now persist immediately.
- Smoke-testing the **deployed** site found two bugs the suite missed: a reload within 2 s of first boot created a different world (time-based market ids broke the link), and the ticker stream was subscribed only from Home, so market-page prices froze after navigating away. Fixed (persist at boot; app-wide ticker subscription) and covered by a new deep-link E2E.
- The same live smoke test showed an Up/Down round opened at a placeholder $95,000 while the live price was ~$59,000: in live mode the fallback walk began before Coinbase answered. Fixed: no prices are published while connecting, crypto markets wait for a real price, and any source switch voids affected markets immediately.
- The receipt E2E correctly **rejected** a memo with a trailing `0x00` (from the v0 lookup-table section) that the test wallet had copied. The verifier was right; the test wallet was fixed.

## Last recorded run

Unit 65/65, E2E 19/19 locally and in CI (Ubuntu), typecheck and lint clean. CI re-runs everything on each push.
