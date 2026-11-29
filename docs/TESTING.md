# Testing

## Suites

| Layer | Tool | File (tests) | What it proves |
|---|---|---|---|
| Engine rules | Vitest | `src/engine/exchange.test.ts` (25) | fees; rest, mint, burn, transfer; maker/taker fees; price improvement; price-time priority + self-trade prevention; partial fills; average cost and realized P&L; market BUY budget incl. fees; rejections leave state untouched; `PRICE_MOVED`; IOC remainder; $4/$50 limits; invalid input; insufficient balance; no double spend or double sell; idempotency; closed markets; cancel release; cancel-after-fill race; forbidden cancel; resolution; void |
| Engine properties | fast-check | `src/engine/exchange.property.test.ts` (2 × 400/200 runs) | invariants after every step of random flows and after settlement |
| Ledger, determinism, recovery | fast-check | `src/engine/ledger.test.ts` (10) | journal-derived balances = stored balances over 300 random flows (deposits, replaces, settlement); fees journaled exactly once; rejected commands journal nothing; mint journaling; **replay = identical state** (200 runs); **crash at a random point → checkpoint + log = same state** (200 runs); same orders → same trades; atomic replace incl. exact rollback and queue priority, idempotency, races |
| Simulator | Vitest | `src/sim/simulator.test.ts` (3) | crypto markets wait for a real price; a source switch voids and replaces; liquidity-only mode never takes |
| Demo host | Vitest | `src/server/server.test.ts` (15) | catalog + liquidity; 1 simulated hour of invariants; snapshot then sequential deltas; one delta per flush; RPC → account delta; rate limiting; SIWS valid/replay/tampered/wrong key/expired; receipts verified/mismatch/wrong signer/duplicate/no session; price parsing |
| Multi-user core | Vitest | `src/server/core.test.ts` (9) | anonymous trading refused; sign-in creates and binds accounts; two users match each other, **maker told explicitly**, deltas private; cannot cancel others' orders; independent per-session sequences; `BAD_REQUEST` + metrics; demo controls forbidden; faucet limit; disconnect cleanup |
| Server + PostgreSQL | Vitest + PGlite / PostgreSQL 17 | `server/app.test.ts` (8) | migrations, commands and projections, hashed sessions, **SQL ledger reconciliation**; **graceful restart = identical state**; **crash without checkpoint → replay** (sessions survive); **100 concurrent orders + racing duplicates**; **commit failure → crash-only**; REST pagination, headers, CORS, 400/401/404/405; WebSocket origin rejection; full trade over a real socket + REST orders and ledger |
| Client | Vitest | `src/client/exchangeClient.test.ts` (7), `portfolio.test.ts` (5) | snapshot + deltas; gap → resync; duplicates ignored; ref-counted subscriptions; typed RPC errors; offline/reconnect; one drain per frame; portfolio merge |
| Components | Testing Library | `src/features/trade/*.test.ts(x)` (9) | quote = engine charge; live prices; < $4 blocked; book click → limit pre-fill; exactly one idempotent `placeOrder` with slippage guard |
| End-to-end | Playwright | `e2e/*.spec.ts` (27) | discovery, filters, URL state; market page; market buy → confirm → portfolio; limit → open → cancel; validation; quick trade; **keyboard-only order**; offline → resync; reload keeps state; deep link; **console hygiene (no page errors or CSP violations on 10 routes)**; **axe on 9 pages**; wallet connect → Devnet balance → SIWS; **Devnet receipt verified**; mobile layout |
| Multi-user E2E | Playwright + real server | `e2e/multiuser.spec.ts` (3) | signed-out browse, sign-in gating; **two browsers trade with each other** through the Node server (PGlite), maker notified, private portfolios, shared leaderboard; **socket killed → automatic reconnect → resync** |

Total: **93** Vitest tests and **27** Playwright tests. CI runs the server suite a second time against **PostgreSQL 17**, with a fresh database per test.

## Commands

```bash
npm test                    # 93 tests (PGlite for the database tests)
DATABASE_URL_TEST=postgres://user:pass@localhost:5432/postgres npx vitest run server
npm run e2e                 # builds demo + server + server-mode client; 27 tests
npm run bench               # engine + server latency → docs/measurements/
npm run perf                # browser rendering, interaction latency, memory → docs/measurements/
```

The wallet E2E tests register a standards-compliant Wallet Standard wallet (WebCrypto Ed25519) and intercept Devnet RPC for page and worker. All PULSE code runs; only the chain is mocked. Nothing here was tested with a physical Phantom install.

## Bugs the tests caught (each now has a regression test)

| Bug | Caught by |
|---|---|
| A reload within 2 s of first boot lost the world (time-based ids) | live-site smoke test → deep-link E2E |
| Market-page prices froze after leaving Home | live-site smoke test → deep-link E2E |
| Up/Down rounds opened at a placeholder price before the live feed answered | live-site probe → simulator tests |
| `jsonb` reordered keys, making replay non-deterministic | graceful-restart integration test |
| Maker-fill notifications missed when a snapshot replaced the cache | CI multi-user E2E → server-stated `makerFills` + core test |
| nginx dropped security headers (`add_header` inheritance) | CI Docker smoke test |
| zod leaked into the first-paint vendor chunk (+23 KB gz) | bundle measurement |
| Late-arriving markets reordered the grid (CLS up to 0.11) | Lighthouse + real-browser layout-shift probe |
| Confirm dialog focused "close", so Enter cancelled | keyboard-only E2E |
| Contrast, label/name mismatch, colour-only link, `role=img` around focusables | axe |
| Two-trader test ignored the $4 minimum on the NO side | multi-user E2E (test fix) |
| Two-trader test raced bot takers on CI; asserted an exact count on a shared server | CI (fixed with liquidity-only mode `PULSE_SIM_TAKERS=0` + test changes) |

## Last recorded results

Local (Windows 11, Node 24): 93/93 Vitest, 27/27 Playwright, typecheck and lint clean. CI (Ubuntu) runs all of the above plus PostgreSQL 17, Docker compose and gitleaks on every push.
