# Performance

The role description puts speed first, so every claim here links to a measurement file in [`measurements/`](measurements). Numbers are from one machine (Windows 11, Node 24, Chromium 1255 via Playwright) and will vary on others.

## Techniques

| Technique | Where | Why |
|---|---|---|
| Exchange in a Web Worker | `server/worker.ts` | matching, bots, persistence never block rendering |
| Server-side coalescing | `ExchangeServer.flush()` every 100 ms | 500 engine events → ≤ 1 message per channel |
| Book level diffs | `flush()` | send changed `(side, price)` levels, not the whole book |
| Frame batching | `ExchangeClient.schedule()` | apply all queued messages once per frame |
| Per-key subscriptions | `useTicker(id)` via `useSyncExternalStore` | a price change re-renders one card, not the grid |
| `memo` rows | `MarketCard`, `BookRow`, `TradeRow`, `PositionRow`, `OrderRow` | only rows whose props change re-render |
| Chart outside React | `PriceChart` subscribes to the ticker store → `series.update()` in rAF | no React work for live chart points |
| TanStack Query | `select` slices (`usePortfolio(p => p.account.cashMicro)`), `initialData` from the list cache, `keepPreviousData` | navbar re-renders only when cash changes; instant market page from a card; no chart flash on range change |
| Sorting snapshot | Home sorts when filters change, not per tick | stable layout, no churn |
| One shared clock | `useServerNow()` | one interval for every countdown |
| Route + vendor splitting | `routes.tsx`, `manualChunks` | chart (53 KB gz) and Solana SDK (12.6 KB gz) off the first load |
| `content-visibility: auto` | long tables | browser skips off-screen rows |
| Reserved layout | `scrollbar-gutter: stable`, fixed-height live rail with skeletons | no layout shift |
| Single ticket mount | `useMediaQuery` instead of CSS-hidden duplicates | no hidden component doing work |

## Measured results

### Lighthouse 12.8.2 (production build, `vite preview`, `?feed=sim`)

`lighthouse-summary-before.json` → `lighthouse-summary.json`

| | Perf | A11y | Best pr. | SEO | FCP | LCP | TBT | CLS |
|---|---|---|---|---|---|---|---|---|
| Desktop, before | 76 | 100 | 100 | 82 | 0.5 s | 0.6 s | 0 ms | **0.958** |
| Desktop, after | **100** | 100 | 100 | **100** | 0.5 s | 0.6 s | 0 ms | **0.038** |
| Mobile, before | 77 | 96 | 100 | 82 | 2.4 s | 2.5 s | 120 ms | **0.312** |
| Mobile, after | **87** | **100** | 100 | **100** | 2.3 s | 2.5 s | 350 ms | **0.022** |

What changed between the runs:
- **CLS (desktop 0.947 of the total):** the vertical scrollbar appeared once content loaded, narrowing the viewport and shifting every centred container. Fixed with `scrollbar-gutter: stable`.
- **CLS (mobile 0.29):** the "Live now" rail was inserted above the grid after data arrived. It now reserves its height with skeleton cards.
- **A11y/SEO:** the mobile wallet link got an accessible name, "Learn more" became "About this demo", and `robots.txt` was added.

Mobile TBT went from 120 ms to 350 ms between the two runs with no relevant code change. Lighthouse's simulated throttling is noisy for TBT, and both values are reported as measured. The remaining mobile cost is React + app initialisation on a 4×-throttled CPU.

### Initial JavaScript

`bundle-before.json`, `bundle-after.json` (`node scripts/measure-bundle.mjs`, gzip level 9, every file `index.html` loads before first render):

| | JS gzip | JS raw |
|---|---|---|
| Solana SDK grouped with Wallet Standard (preloaded) | 151.1 KB | 476.8 KB |
| Wallet Standard split into its own 2 KB chunk; SDK lazy | **138.6 KB** | **436.3 KB** |

### Rendering under load

`frame-batching.json` (`npm run perf`): market page (book + tape + chart + ticket live), simulation at *Stress*, **4× CPU throttle**, 10 s window.

| Mode | Avg FPS | p95 frame | Frames > 33 ms | Long tasks |
|---|---|---|---|---|
| Frame batching off (`?batch=off`) | 58.4 | 16.8 ms | 1.2% | 1 (55 ms) |
| Frame batching on (default) | 58.7 | 16.8 ms | 0.7% | 2 (116 ms) |

**Honest reading:** client-side frame batching makes no meaningful difference here, because the worker already coalesces everything into ≤ 1 delta per channel per 100 ms, so only a handful of messages arrive per frame. The client-side batch is a safety net for a real network, where packets can arrive in bursts. What carries the result is server-side coalescing plus fine-grained subscriptions: the page holds ~58–59 fps under stress on a throttled CPU.

### Engine throughput

`engine-throughput.json` (`npm run bench`): 5,000 random orders per round (70% limit, 30% market) from 8 accounts into one book, 7 rounds, Node 24.19:

**≈160,700 orders/s** (median 31.1 ms per 5,000 orders, 6.2 µs/order), ~4,200 fills per round, invariants verified after each round.

## How to reproduce

```bash
npm run build && node scripts/measure-bundle.mjs after
npm run bench
npm run perf
npx vite preview --port 4173 &
CHROME_PATH=<chromium> npx lighthouse@12 "http://localhost:4173/?feed=sim" --preset=desktop --output=json --output-path=docs/measurements/lighthouse-desktop.json
```
