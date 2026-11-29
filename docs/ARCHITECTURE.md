# Architecture

PULSE is a modular monolith. One TypeScript exchange core runs in two hosts: a Web Worker (demo mode) and a Node.js server (multi-user mode). The browser client is the same in both; only the transport differs.

```mermaid
flowchart LR
  subgraph Browser
    UI[React pages and components]
    Q[TanStack Query cache<br/>requests + portfolio]
    L[Live stores<br/>ticker · book · trades · feed]
    Z[Zustand<br/>pending orders, settings, wallet, toasts]
    C[ExchangeClient<br/>RPC · subscriptions · seq gaps · frame batching]
  end
  subgraph "Demo host (Web Worker)"
    WS1[ExchangeServer<br/>one session]
    IDB[(IndexedDB)]
  end
  subgraph "Server host (Node.js)"
    HTTP[HTTP: REST · health · metrics]
    WSS[WebSocket gateway<br/>origin check · heartbeats · limits]
    ST[PgStore<br/>group commit · checkpoints]
    PG[(PostgreSQL)]
  end
  CORE[ExchangeCore<br/>sessions · RPC · fan-out]
  ENG[Exchange<br/>CLOB + journaled ledger]
  SIM[Simulator<br/>bots · rounds · matches]
  CB[(Coinbase public ticker)]
  DEV[(Solana Devnet RPC)]

  UI --> Q & L & Z
  Q & L --> C
  C -- postMessage --> WS1
  C -- WebSocket --> WSS
  WS1 --> CORE
  WSS --> CORE
  HTTP --> CORE & PG
  CORE --> ENG
  SIM --> ENG
  WS1 <--> IDB
  ENG -- commands · journal · events --> ST --> PG
  SIM -. spot prices .- CB
  CORE -. receipt verification .-> DEV
```

## Modules

| Path | Responsibility | Depends on |
|---|---|---|
| `src/engine/` | Exchange: order book, matching, journaled ledger, settlement, command log, invariant checker. Pure TS, no I/O. | — |
| `src/sim/` | Fictional market catalog, fair-value models, market-maker/taker bots, 5-minute Up/Down rounds, simulated live matches. | engine |
| `src/server/core.ts` | `ExchangeCore` + `Session`: RPC dispatch, auth binding, rate limits, read models, once-per-flush fan-out. Host-independent. | engine, sim |
| `src/server/{protocol,schemas,auth,receipts,feed,metrics}.ts` | Wire types, zod schemas, SIWS auth, Devnet receipt verification, price feed, metrics registry. | — |
| `src/server/{server,worker,storage}.ts` | Demo host: single-session wrapper, worker entry, IndexedDB persistence. | core |
| `server/` | Node host: config, HTTP/WebSocket app, PostgreSQL store, migrations, recovery. | core, `pg`, `ws` |
| `src/client/` | `ExchangeClient`, transports (worker, WebSocket), live stores, TanStack Query hooks, mode selection. | protocol types |
| `src/features/` | Pages: markets, market, trade, portfolio, leaderboard, wallet, settings, about. | client, ui |
| `src/ui/` | Shared primitives, formatting, hooks, toasts, icons, Web Vitals. | — |

The engine knows nothing of hosts; the core knows nothing of React; the client imports only types from the server. That is what makes the transport swappable.

## The engine as a deterministic state machine

Every state change is a **command** (`placeOrder`, `cancelOrder`, `replaceOrder`, `deposit`, `addMarket`, `resolveMarket`, …). A command either succeeds completely or throws before changing anything. On success the engine reports:

- the command and its exact arguments (`onCommand`), which is replayable;
- the journal entries it produced (`onJournal`): double-entry transfers between ledger accounts;
- the change events it emitted (`onEvents`): orders, trades, positions, markets, activity.

Given the same command sequence, the engine produces the same state, ids and journal. A property test replays random command logs and checks the result is byte-identical. Hosts rely on this for persistence and recovery.

## State model in the browser

| Kind | Where | Why |
|---|---|---|
| Request/response server state | TanStack Query | caching, dedupe, retries, `keepPreviousData` for chart ranges |
| Streaming server state | `KeyedStore` / `BookStore` / `TradesStore` via `useSyncExternalStore` | many updates per second; components subscribe to exactly one key |
| Account state | `account` channel → merged into the Query cache | one source of truth for every portfolio consumer |
| UI state | Zustand / component state | pending orders, settings, wallet connection, dialogs |
| URL state | search params | shareable filters, back button works |

Money is computed only in the engine. The ticket's preview (`quoteOrder`) mirrors the engine's rules, and a test asserts the preview equals what the engine charges.

## Placing an order (server mode)

```mermaid
sequenceDiagram
  participant T as TradeTicket
  participant C as ExchangeClient
  participant G as WS gateway
  participant X as ExchangeCore / Exchange
  participant S as PgStore
  participant DB as PostgreSQL

  T->>T: quoteOrder() preview + validation
  T->>C: rpc('placeOrder', {clientOrderId, …, price: slippage guard})
  C->>G: {t:'rpc', …}
  G->>X: Session.handle → zod validate → rate limit → auth check
  X->>X: idempotency → validate → reserve → match (single thread)
  X-->>S: onCommand / onJournal / onEvents (queued)
  Note over S: batch closes after ≤ 20 ms
  S->>DB: BEGIN; commands; projections; ledger_entries; COMMIT
  S-->>X: commit resolved
  X-->>C: {t:'res', ok, result}   (only after commit)
  Note over X: next 100 ms flush
  X-->>C: deltas: account (incl. makerFills), book level diffs, trades, ticker
```

If the commit fails, memory is ahead of the database: the store rejects all waiting RPCs and the process exits. The next boot rebuilds from the last checkpoint plus the command log (crash-only design).

## Real-time protocol

Every channel starts with a snapshot (`seq` 1), then deltas (`seq` + 1). Clients drop duplicates and resubscribe on a gap. All deltas carry absolute values (set level / entry / row), so a delta that overlaps a just-received snapshot is harmless. The core computes each changed stream **once per flush** and fans it out with per-session sequence numbers. Details: [API.md](API.md).

The WebSocket transport reconnects with full-jitter exponential backoff (0.5 s to 30 s), pings every 10 s, and treats 25 s of silence as a dead link. After any reconnect the client resubscribes every channel. The worker transport has the same semantics without the network.

## Concurrency

Matching is single-threaded: in the worker by construction, in Node because each RPC's engine call is synchronous. Commands are totally ordered by the in-memory sequencer before they are persisted, so there are no row locks and no lost updates. Durable acknowledgement comes from group commit. Scaling beyond one process would partition markets across sequencers; see [INTERVIEW_GUIDE.md](INTERVIEW_GUIDE.md).

## Why Redis is not used

With one sequencer process there is no cross-process fan-out or shared rate-limit state to coordinate, so Redis would add an operational dependency without a job. It becomes useful when multiple WebSocket gateways front one or more sequencers (pub/sub fan-out, shared token buckets). That design is described, not built.

## Code splitting

| Chunk | Loaded when |
|---|---|
| react, router, vendor, wallet-standard, entry | first paint (142 KB gz total) |
| page chunks | route visited |
| `charts` (Lightweight Charts) | market page |
| `solana` (@solana/kit) | Wallet page, or when recording a receipt |
| `zod` + WebSocket transport | server-mode builds only |
| `worker` | demo mode, off the main thread |
