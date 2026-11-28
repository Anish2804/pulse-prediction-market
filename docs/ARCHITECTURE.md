# Architecture

PULSE is a **modular monolith in the browser**: a React UI on the main thread and an "exchange server" in a dedicated Web Worker, talking over a protocol shaped exactly like a production WebSocket API.

```mermaid
flowchart LR
  subgraph Main thread
    UI[React pages & components]
    Q[TanStack Query cache<br/>request/response + portfolio]
    L[Live stores<br/>ticker · book · trades · feed]
    Z[Zustand<br/>UI state: pending orders, settings, wallet, toasts]
    C[ExchangeClient<br/>RPC · subscriptions · seq/gap detection · frame batching]
    W[Wallet Standard<br/>+ @solana/kit lazy]
  end
  subgraph Web Worker
    S[ExchangeServer<br/>RPC dispatch · channel fan-out · 100ms coalescing]
    E[Exchange<br/>CLOB + ledger]
    SIM[Simulator<br/>bots · Up/Down rounds · live matches]
    A[Auth<br/>SIWS nonces · sessions · rate limit]
    R[Receipts<br/>on-chain verification]
    DB[(IndexedDB)]
  end
  CB[(Coinbase public<br/>WebSocket ticker)]
  DEV[(Solana Devnet RPC)]

  UI --> Q & L & Z
  Q & L --> C
  C <-- postMessage --> S
  S --> E & A & R
  SIM --> E
  S <--> DB
  SIM <-- spot prices --- CB
  R --> DEV
  W --> DEV
```

## Modules

| Path | Role | Depends on |
|---|---|---|
| `src/engine/` | Pure TypeScript exchange: money units, fee schedule, order book, matching, ledger, settlement, invariant checker. No DOM, no I/O. | nothing |
| `src/sim/` | Market catalog (fictional entities), fair-value models (logit random walk, log-normal threshold, Poisson in-play), bots, Up/Down rounds, live matches. | engine |
| `src/server/` | `ExchangeServer` (RPC + channels + batching), wire protocol types, price feed, SIWS auth, receipt verification, IndexedDB storage, worker entry. | engine, sim |
| `src/client/` | `ExchangeClient` (transport, RPC, subscriptions, resync), live stores + hooks, TanStack Query hooks, optimistic order state, portfolio delta merge. | server/protocol types only |
| `src/features/` | Feature folders: `markets`, `market`, `trade`, `portfolio`, `leaderboard`, `wallet`, `about`. | client, ui |
| `src/ui/` | Shared primitives (Button, Segmented, Dialog, Badge, Skeleton, Empty/Error states, ErrorBoundary), formatting, hooks, toasts, icons, Web Vitals. | — |
| `src/app/` | Router, layout (navbar, bottom nav, banners), System panel. | features |

The engine knows nothing about the worker; the server knows nothing about React; the UI only imports **types** from the server. Those boundaries are what make the transport swappable.

## The three kinds of state

"State that does not surprise people" starts with putting each kind of state in exactly one place.

| Kind | Where | Examples | Why there |
|---|---|---|---|
| **Server state, request/response** | TanStack Query | market list, market detail, history, leaderboard, receipts | caching, dedupe, retries, `keepPreviousData` for chart range switches |
| **Server state, streaming** | Live stores (`KeyedStore`, `BookStore`, `TradesStore`) read via `useSyncExternalStore` | tickers, order books, trade tapes, price feed | many updates per second; per-key subscriptions so only the affected component renders |
| **Account state** | Pushed over the `account` channel **into** the TanStack Query cache (`setQueryData` + `mergePortfolio`) | balances, open orders, positions, activity | one source of truth for every portfolio consumer; select functions limit re-renders |
| **UI state** | Zustand / component state | in-flight orders, settings, wallet connection, dialogs, toasts | never mixed with server data |
| **URL state** | React Router search params | home filters (`?cat=&q=&sort=`), portfolio tab | shareable, survives reload, back button works |

Financial logic lives **only** in the engine. The UI's `quoteOrder()` mirrors the engine's rules to preview a trade, and a test asserts the preview equals what the engine actually charges.

## Data flow: placing an order

```mermaid
sequenceDiagram
  participant T as TradeTicket
  participant M as usePlaceOrder (TanStack mutation)
  participant C as ExchangeClient
  participant S as ExchangeServer (worker)
  participant E as Exchange

  T->>T: quoteOrder() from live book (preview, validation)
  T->>M: mutate({clientOrderId, …, price: slippage guard})
  M->>M: add "Submitting…" row (optimistic)
  M->>C: rpc('placeOrder')
  C->>S: {t:'rpc', id, method, params}
  S->>S: rate limit (token bucket)
  S->>E: placeOrder()
  E->>E: idempotency → validate → reserve → match → rest/IOC
  E-->>S: result + events
  S-->>C: {t:'res', ok, result}
  S->>S: persist soon (user action)
  Note over S: next 100ms flush
  S-->>C: delta account (orders, positions, activity)
  S-->>C: delta book:<id>, trades:<id>, ticker
  C->>C: queue → apply once per animation frame
  M->>M: remove pending row, toast fill result
```

## Real-time protocol

Every channel starts with a **snapshot** (seq = 1) and continues with **deltas** (seq + 1). The client discards duplicates, and on any gap it unsubscribes and resubscribes to get a fresh snapshot. Going offline fails in-flight RPCs with `DISCONNECTED`; reconnecting resubscribes every channel. Details: [API.md](API.md).

Batching happens at two levels:

1. **Server coalescing.** Engine events only mark channels dirty; `flush()` runs every 100 ms and emits at most one delta per subscribed channel. For order books it sends **level diffs** (`[side, price, shares]`, 0 = remove) computed against what that client last received.
2. **Client frame batching.** Inbound messages queue and apply once per `requestAnimationFrame` (a timer when the tab is hidden).

## Why a Web Worker instead of a server?

- **Fully functional with zero hosting.** Anyone can open the link and trade; nothing sleeps, no cold starts, no secrets.
- **Main thread stays free.** Matching, simulation (bots trade continuously), JSON-free structured cloning to IndexedDB: none of it competes with rendering.
- **Same shape as production.** Snapshot/delta channels, RPC with error codes, idempotency keys, rate limits, nonce auth and on-chain verification are all implemented as a backend would implement them.

The cost is that each browser has its own exchange: users don't trade with one another. That's disclosed in the UI.

### Swapping in a real backend

`ExchangeClient` depends only on the `Transport` interface (`send`, `onMessage`, `close`). A WebSocket transport is ~20 lines: `JSON.stringify` on send, `JSON.parse` on message, and reconnect calling `setNetwork({ offline })`. The worker's `ExchangeServer` can run unchanged in Node behind `ws`. The persistence calls (`snapshot()`) are the seam for a real database; [DATA_MODEL.md](DATA_MODEL.md) maps each entity to PostgreSQL tables.

## One exchange per browser

The exchange persists to IndexedDB, so two tabs would overwrite each other. `main.tsx` takes a **Web Lock** (`navigator.locks`). A second tab shows "PULSE is open in another tab" with *Use here*, which steals the lock; the original tab closes its worker and shows "moved to another tab".

## Code splitting

| Chunk | Loaded when |
|---|---|
| `react`, `router`, `vendor`, `wallet-standard`, entry | first paint |
| `MarketPage`, `PortfolioPage`, … | route visited |
| `charts` (Lightweight Charts, 53 KB gz) | market page opens |
| `solana` (@solana/kit, 12.6 KB gz) | Wallet page, or the moment a receipt is recorded (`import('./solana')`) |
| `worker` | at startup, off the main thread |
