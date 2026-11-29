# Interview guide

Short, defensible answers, each pointing to code or a measurement.

## Architecture

**What is PULSE, in one sentence?**
A real-time prediction-market terminal whose React client runs against one TypeScript exchange core, hosted either in a Web Worker (demo) or in a Node server with PostgreSQL (multi-user).

**Why one core in two hosts?**
The demo needs zero hosting and keeps the main thread free; the server provides shared state and durability. The engine is pure and deterministic, so both hosts reuse it without duplicating money logic (`src/engine`, `src/server/core.ts`).

**Where does each kind of state live?**
Request/response data in TanStack Query; streams in per-key external stores read with `useSyncExternalStore`; the account stream merged into the Query cache; UI state in Zustand; filters in the URL. Money is computed only in the engine.

## Engine and ledger

**Explain mint/burn and the single book.** YES + NO = $1, so a YES buyer at x and a NO buyer at 100 − x jointly fund a new pair; two sellers do the reverse. One YES-priced book holds all four intents (`TRADING_ENGINE.md`).

**How do you prove the books balance?** Every balance change is a journaled transfer (`move()`). Invariants: conservation against deposits, reservations, share locks, YES = NO = collateral/$1, clearing = 0. Property tests rebuild balances from the journal alone and compare; the server re-checks invariants after recovery and refuses to start otherwise.

**How do you prevent double spending?** Reserve before match, single-writer sequencing, idempotency keys (engine + unique index).

**How is replace atomic?** One command: cancel, then place. If the place is rejected, the state is restored from a snapshot taken at the start of the command, so the original keeps its queue position. Tested, including rollback.

**What did the ledger cost?** Measured on the same machine, back to back: 0–28% of raw matching throughput (`engine-ab.json`). A fair price for auditability.

## Persistence and recovery

**How do orders become durable?** Event sourcing with group commit: commands, journal and projections in one transaction every ~20 ms; the RPC replies only after commit (`server/store.ts`).

**What happens if a commit fails?** Memory is ahead of the database, so the store fails pending requests and the process exits; the next boot loads the checkpoint, replays later commands, verifies invariants, then serves.

**A bug you found in persistence?** `jsonb` reorders object keys. The engine iterates maps in insertion order, so a checkpoint restored from `jsonb` could replay differently. A restart test caught it; checkpoints and commands use `json`.

**Why no row locks?** Matching is totally ordered by a single in-memory sequencer, so the database sees one writer. Scaling means partitioning markets across sequencers, with per-user balance coordination (e.g. per-account reservations or a balance service), plus Redis pub/sub fan-out to gateways.

## Real-time

**How does the UI stay consistent?** Snapshot + sequenced deltas, gap → resubscribe, absolute-value deltas (idempotent on overlap), reconnect with full-jitter backoff, heartbeats, resync on every reconnect. Tested by killing the real socket in Playwright (`multiuser.spec.ts`).

**A real-time bug you fixed?** Resting-fill notifications were inferred by diffing incoming orders against the cache; when a snapshot replaced the cache at the wrong moment, the fill went unnoticed. This happened only on CI. The fix: the server states `makerFills` explicitly. Lesson: don't infer events from state diffs when the source of truth knows them.

## Frontend performance

**Biggest measured wins?** Real-browser CLS 0.11 → 0.0025 by appending late-arriving markets instead of re-sorting (`cls-real-browser.json`); initial JS 165.8 → 142.2 KB by keeping zod out of the first-paint chunk; frame batching cut p95 frame time 50 → 33 ms under stress at 4× throttle (`frame-batching.json`).

**What is still weak?** Mobile Lighthouse TBT (~1.35 s at 4× CPU). Next: progressive rendering of below-the-fold cards, deferring the live rail, an SSR shell.

**How do you avoid wasted renders?** Per-key subscriptions, memoised rows, Query `select`, chart updates outside React, one shared clock, a single mounted ticket.

## Security

**SIWS replay?** Server-built message; random nonce, 5-minute expiry, deleted on first use; exact-message match; Ed25519 verification; allowed origin; the client refuses to sign a message naming another host or address.

**Sessions?** Only SHA-256 of the token is stored, so a database dump yields no usable tokens.

**Input?** zod validates every message and RPC; the engine re-validates business rules; SQL is parameterised; payload, connection and subscription caps.

## Testing

**Most valuable test?** Crash recovery as a property: run random flows, checkpoint at a random point, continue, then restore and replay; the state must be byte-identical. It turns "we think recovery works" into evidence.

**How do you test multi-user?** Two Playwright browser contexts with standards-compliant test wallets trade with each other through a real server: the maker is notified and portfolios stay private.

## What I would do next

1. Host the server (TLS, managed PostgreSQL) and add cookie sessions.
2. Fix mobile TBT (progressive rendering, SSR shell).
3. Manual screen-reader passes.
4. Partitioned sequencers if load ever required it.
