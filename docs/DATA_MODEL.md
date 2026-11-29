# Data model and persistence

PULSE has two persistence backends behind the same engine.

| Mode | Store | What is saved |
|---|---|---|
| Demo | IndexedDB (`pulse` / `state` / `exchange-v2`) | one structured-clone snapshot of the whole state, at most every 2 s and immediately after any user action |
| Server | PostgreSQL | append-only command log + periodic checkpoints (source of truth) + relational projections |

## PostgreSQL (server mode)

Migrations live in [`server/migrations/`](../server/migrations) and run at boot inside a transaction. A checksum is recorded in `schema_migrations`, so an edited migration is detected. Money is `bigint` micro-USDC; prices are `smallint` cents with `check (price between 1 and 99)`.

### Source of truth

| Table | Purpose | Notes |
|---|---|---|
| `commands` | every successful engine command, in order | `seq` PK; `command json` |
| `checkpoints` | full engine + simulator state at a command seq | last 3 kept; `state json` |

`json` (not `jsonb`) is deliberate. `jsonb` reorders object keys, and the engine iterates its maps in insertion order (for example, which orders a market close cancels first). A checkpoint must be restored exactly as written for replay to be deterministic. A restart test caught this.

### Projections (written in the same transaction as their commands)

| Table | Key / constraints | Indexes |
|---|---|---|
| `accounts` | `id` PK; `locked_micro ≥ 0`; `cash_micro ≥ 0` unless `treasury` | — |
| `users` | `wallet_address` PK (base58 check); `account_id` unique FK | — |
| `sessions` | `token_hash` PK (SHA-256 hex, length 64); FK account | `expires_at` |
| `markets` | `id` PK; `slug` unique; kind/status/outcome checks; full row in `data` | `(status, closes_at)` |
| `orders` | `id` PK; **unique `(account_id, client_order_id)`**; `0 ≤ filled ≤ shares`; price 1–99 | `(account_id, status, created_at desc)`; partial index on live orders by `(market_id, price)` |
| `trades` | `id` PK; FKs to market and both accounts; fees ≥ 0 | `(market_id, ts desc, id desc)`; maker/taker by time |
| `positions` | PK `(account_id, market_id, outcome)`; shares ≥ 0 | — |
| `ledger_entries` | `n` PK; `amount_micro > 0`; FK `command_seq → commands` | `txn`; debit and credit account |
| `activity` | `id` PK; FK account | `(account_id, ts desc, id desc)` |
| `market_resolutions` | `market_id` PK; result YES/NO/VOID | — |
| `transaction_receipts` | `trade_id` PK; **`signature` unique** | — |

The database enforces the important rules independently of the application: idempotency (unique client order id), one receipt per Devnet signature, non-negative locks, valid prices, and `amount > 0` for every journal entry.

### Write path: group commit

`PgStore` (in [`server/store.ts`](../server/store.ts)) receives every command, journal entry and change event as the engine produces them. Every `PULSE_COMMIT_INTERVAL_MS` (default 20 ms) it:

1. captures the batch **synchronously**, so the in-memory state equals the state after the last queued command;
2. builds projection rows from that state;
3. in **one transaction**: inserts commands, upserts projections, inserts ledger entries, applies queued writes (sessions, receipts), and optionally writes a checkpoint at exactly the batch's last seq;
4. resolves the waiting RPCs, which only now reply to clients.

Inserts are multi-row and chunked below PostgreSQL's 65,535-parameter limit.

### Recovery

1. Load the latest checkpoint (if any) and all commands with a greater `seq`.
2. Start an engine from the checkpoint and **replay** those commands with persistence hooks off.
3. Load live sessions and receipts from their tables (they commit outside checkpoints).
4. Run `checkInvariants`; **refuse to start** if anything fails.
5. Write a fresh checkpoint, then accept traffic.

If a commit fails at runtime, memory is ahead of the database. The store rejects every waiting request and the process exits (`restart: unless-stopped` in compose); the next boot recovers from the log. Tests cover graceful restart, crash without a final checkpoint (sessions survive), and commit failure.

### Pagination

REST lists use keyset pagination: `(ts, id) < (cursor)` ordered `desc`, with an opaque base64url cursor. Pages never skip or duplicate rows when new rows arrive. Limits are clamped to 1–200.

## Engine state (both modes)

`ExchangeState` holds `accounts`, `markets`, `orders`, `books` (per-price FIFO queues of order ids), `positions`, `trades` (last 300 per market), `history` (price points), `stats`, `collateralMicro`, `activity` (last 600), `clientOrders` (idempotency index), `commandSeq`, `depositedMicro` and `journalN`. Terminal bot orders are pruned to bound memory; user orders are kept.
