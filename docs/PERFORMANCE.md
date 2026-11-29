# Performance

Every number links to a file in [`measurements/`](measurements). Environment unless stated: Windows 11 laptop, Intel Core i5-1135G7 (4 cores / 8 threads), Node 24.19, Chromium 159 via Playwright, production build served by `vite preview`, `?feed=sim` (no external network). This laptop's throughput varies up to ~2× between runs with thermal state, so comparisons are made within one session.

## Techniques

| Technique | Where | Why |
|---|---|---|
| Exchange off the main thread | Web Worker (demo) / server | matching, bots and persistence never block rendering |
| Server-side coalescing | `ExchangeCore.flush()` every 100 ms | many engine events → ≤ 1 delta per channel per session |
| Compute once, fan out | core flush | ticker entries and book diffs computed once, sent to every subscriber |
| Book level diffs | flush | changed `(side, price)` levels only |
| Frame batching | `ExchangeClient` | queued messages applied once per animation frame |
| Per-key subscriptions | `useTicker(id)` via `useSyncExternalStore` | one price change re-renders one card |
| `memo` rows | cards, book, tape, positions, orders | unchanged rows skip rendering |
| Chart outside React | `PriceChart` → `series.update()` in rAF | live points cause no React work |
| Query `select` slices | `usePortfolio(p => p.account.cashMicro)` | the navbar re-renders only when cash changes |
| Stable grid order | `HomePage` | late-arriving markets append; no reflow under the cursor |
| Reserved layout | `scrollbar-gutter: stable`, measured rail height, fixed-width stats, preloaded font | no layout shift |
| Route + vendor splitting | `routes.tsx`, `manualChunks` | chart, Solana SDK, zod and WebSocket transport off first paint |
| One shared clock | `useServerNow()` | one interval for every countdown |
| `content-visibility: auto` | long tables | off-screen rows skipped |
| Journal objects only when consumed | `Exchange.move()` | demo mode doesn't pay for persistence it doesn't use |

## Results

### Lighthouse 12.8.2, median of 3 runs per preset ([`lighthouse-summary.json`](measurements/lighthouse-summary.json))

| | Perf | A11y | BP | SEO | FCP | LCP | TBT | CLS |
|---|---|---|---|---|---|---|---|---|
| Desktop | **97** (96–97) | 100 | 100 | 100 | 0.44 s | 0.70 s | 143 ms | 0.004 |
| Mobile (slow 4G, 4× CPU) | **69** (68–69) | 100 | 100 | 100 | 1.63 s | 2.94 s | **1,352 ms** | 0 |

History on the home page ([`lighthouse-summary-before.json`](measurements/lighthouse-summary-before.json) is the first-version baseline):

| Change | Effect (measured) |
|---|---|
| `scrollbar-gutter: stable` + reserved live rail (first version) | desktop CLS 0.958 → 0.038 |
| zod moved out of the first-paint `vendor` chunk | initial JS 165.8 → 142.2 KB gz; mobile TBT 780 → 420 ms in the same session |
| Stable grid order + measured rail height + font preload + fixed-width stats | real-browser CLS (5 loads) 0.003–0.112 → **0.0025** every run ([`cls-real-browser.json`](measurements/cls-real-browser.json)) |

### Initial JavaScript ([`bundle-*.json`](measurements))

`node scripts/measure-bundle.mjs` gzips (level 9) every script `index.html` loads before first render.

| Build | JS gzip |
|---|---|
| First version, Solana SDK preloaded | 151.1 KB |
| SDK lazy | 138.6 KB |
| Current (adds depth chart, dashboard, recent markets, server-mode support) | **142.2 KB** |

Lazy chunks: worker 62.8 KB, charts 53.0 KB, Solana SDK 12.6 KB, market page 6.8 KB.

### Rendering under load ([`frame-batching.json`](measurements/frame-batching.json))

Market page (book + depth + tape + chart + ticket live), simulation at *Stress* (~12× normal order flow), **4× CPU throttle**, 10 s per run, 3 runs per mode, medians:

| Client frame batching | Avg FPS | p95 frame | Frames > 33 ms | Long-task time |
|---|---|---|---|---|
| Off (`?batch=off`) | 45.8 | 50.0 ms | 8.1% | 1,584 ms |
| On (default) | **49.0** | **33.4 ms** | **5.8%** | 1,577 ms |

In the first version (fewer live components) batching showed no measurable difference (58.4 vs 58.7 fps). With the depth chart and stats added, it now cuts p95 frame time by a third. Long-task time is similar in both modes, because most main-thread work is rendering, which batching doesn't reduce.

### Interaction latency ([`interaction-latency.json`](measurements/interaction-latency.json))

Event Timing API, max duration per interaction, 30 interactions per run (ticket toggles and tab switches) under the same *Stress* load and 4× throttle, 3 runs: **p75 80 ms, p98 200 ms** (median across runs). Web Vitals INP ≈ p98 here, which sits at the "good" threshold (200 ms) under deliberately harsh conditions. Interactions under 16 ms are not reported by browsers and are counted as 16 ms.

### Memory ([`memory-sustained.json`](measurements/memory-sustained.json))

Market page at *Stress* for 3 minutes, sampled every 10 s, GC forced at start and end: main-thread JS heap **6.1 MB → 8.1 MB peak → 7.1 MB after GC**. Stores and tapes are capped (60 trades per tape, 600 activity rows, 4,000 chart points), so growth is bounded. The worker's heap is separate and not included.

### Matching engine ([`engine-ab.json`](measurements/engine-ab.json))

Same machine, same harness, back to back: 5,000 random orders per round, median of 7.

| Pass | Original engine | Journaled ledger + command log |
|---|---|---|
| 1 | 48,248 orders/s | 46,017 orders/s |
| 2 | 107,174 orders/s | 77,211 orders/s |

The auditability layer costs **0–28%** of raw matching throughput. Either figure is orders of magnitude above what the UI or a single server needs.

### Server order latency ([`server-latency.json`](measurements/server-latency.json))

Real WebSocket client → validation → matching → **durable group commit** → reply, on **PGlite** (PostgreSQL compiled to WebAssembly, single connection), so absolute numbers are not representative of a production PostgreSQL server:

| Scenario | Result |
|---|---|
| Sequential, 300 orders | p50 **36.8 ms**, p95 47.4 ms, p99 64.4 ms (dominated by the 20 ms commit window) |
| 8 clients × 100 orders all in flight | 1,055 orders/s; p50 714 ms (queueing behind single-connection commits) |
| Group commit | 304 commits, 3.7 commands per commit on average |
| Invariants afterwards | OK |

## Known limitations and next steps

1. **Mobile TBT ~1.35 s** (Lighthouse, 4× CPU). The home page renders ~25 market cards plus the live rail on first load, and the app shell, router and query setup all run before first interaction. Next: render below-the-fold cards progressively (or virtualise), defer the live rail until idle, and server-render the market list (an SSR/static shell would also cut LCP).
2. **p98 interaction ~200 ms under stress**: most cost is rendering the order book, depth chart and tape on every flush. Next: throttle the depth chart to 4 Hz and move book aggregation for display into the worker.
3. Server numbers on PGlite are not production numbers; the CI PostgreSQL job proves correctness, not speed.

## Reproduce

```bash
npm run build && node scripts/measure-bundle.mjs final
npm run bench                                    # engine + server latency
npm run perf                                     # rendering, interaction latency, memory (~6 min)
npx vite preview --port 4173 &
CHROME_PATH=<chromium> npx lighthouse@12 "http://localhost:4173/?feed=sim" --preset=desktop --output=json --output-path=lh.json
```
