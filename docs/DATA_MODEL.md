# Data model

PULSE keeps its state in one structured-cloned record in IndexedDB (`pulse` database, `state` store, key `exchange-v2`), written at most every 2 s and **immediately after any user action**. The shape is normalised: entities reference each other by id, and nothing is duplicated except derived read models.

Below, each entity is described with its fields, constraints and indexes, followed by how it would map to PostgreSQL if the exchange moved to a server. That migration is a design exercise, not something PULSE ships.

## Entities

### `accounts`

| Field | Type | Notes |
|---|---|---|
| id | string PK | `you`, `mm-1…3`, `tk-1…4`, `treasury` |
| name, isBot | string, bool | bots are labelled in the UI |
| cashMicro | int | spendable USDC; **≥ 0** (treasury exempt) |
| lockedMicro | int | **= Σ reservedMicro of the account's live BUY orders** |
| promoMicro | int | displayed like YeNo's promo credit; not spendable |
| volumeMicro | int | leaderboard |

### `markets`

| Field | Type | Notes |
|---|---|---|
| id PK, slug UNIQUE | string | slug used in URLs |
| question, description, category, tags | string | category ∈ Crypto, Football, Cricket, Politics, Stocks, Weather, Culture |
| kind | `EVENT \| LIVE \| UPDOWN` | |
| status | `OPEN \| CLOSED \| RESOLVED \| VOID` | transitions only forward |
| closesAt, resolvedAt | ms | |
| resolution {source, rules, edgeCases} | | shown on the Resolution tab |
| outcome, voidReason | | set at settlement |
| updown {asset, strikeUsdCents, roundStart, roundEnd, settleUsdCents} | | Up/Down only |
| live {home, away, scores, minute, kickoff} | | in-play only |

### `orders`

| Field | Type | Notes |
|---|---|---|
| id PK | string | |
| clientOrderId | string | **UNIQUE (accountId, clientOrderId)**: idempotency |
| accountId FK, marketId FK | string | |
| outcome, side, type | enums | |
| price | int 1–99 | own-outcome cents (limit, or market guard) |
| shares, filledShares | int | 0 ≤ filled ≤ shares |
| budgetMicro, spentMicro, reservedMicro | int | |
| status, cancelReason, rejectReason | enums | `OPEN → PARTIAL → FILLED` or `→ CANCELLED` |
| seq | int | time priority |

Terminal bot orders are pruned to bound storage; user orders are kept.

### `trades`

`id, marketId, yesPrice, shares, kind (MINT|BURN|TRANSFER_YES|TRANSFER_NO), maker/taker order and account ids, maker/taker fees, ts`. Append-only; the last 300 per market are retained.

### `positions`

Key `(accountId, marketId, outcome)`. `shares, lockedShares (= resting sells), costMicro, realizedPnlMicro, feesPaidMicro, boughtShares, settled {outcome, payoutMicro, ts}`.

### `collateral`

`marketId → micro`. **= $1 × YES outstanding = $1 × NO outstanding** while open; 0 after settlement.

### Other stores

- `history`: price points per market (coalesced to ≥ 2 s).
- `activity`: user audit log (orders, fills, cancels, settlements, deposits, receipts).
- `clientOrders`: idempotency index.
- `auth.nonces`: per address `{nonce, message, expiresAt}`, deleted on first use.
- `auth.sessions`: token → `{address, issuedAt, expiresAt}`.
- `receipts`: tradeId → `{signature, address, memo, tradeHash, status, slot, blockTime}`.

## PostgreSQL mapping (if moved server-side)

```sql
create table users (
  id uuid primary key default gen_random_uuid(),
  wallet_address text unique,            -- base58, 32–44 chars
  created_at timestamptz not null default now()
);

create table balances (
  user_id uuid primary key references users,
  cash_micro bigint not null check (cash_micro >= 0),
  locked_micro bigint not null check (locked_micro >= 0)
);

create table markets (
  id text primary key,
  slug text not null unique,
  question text not null,
  category text not null,
  kind text not null check (kind in ('EVENT','LIVE','UPDOWN')),
  status text not null check (status in ('OPEN','CLOSED','RESOLVED','VOID')),
  closes_at timestamptz not null,
  outcome text check (outcome in ('YES','NO')),
  resolution jsonb not null
);
create index on markets (status, closes_at);

create table orders (
  id bigserial primary key,
  user_id uuid not null references users,
  market_id text not null references markets,
  client_order_id text not null,
  outcome text not null, side text not null, type text not null,
  price smallint not null check (price between 1 and 99),
  shares integer not null check (shares > 0),
  filled_shares integer not null default 0 check (filled_shares between 0 and shares),
  reserved_micro bigint not null default 0,
  status text not null,
  created_at timestamptz not null default now(),
  unique (user_id, client_order_id)                       -- idempotency
);
-- the matching hot path: live orders of one market by price then time
create index orders_book on orders (market_id, price, id) where status in ('OPEN','PARTIAL');

create table trades (
  id bigserial primary key,
  market_id text not null references markets,
  yes_price smallint not null, shares integer not null, kind text not null,
  maker_order_id bigint not null references orders, taker_order_id bigint not null references orders,
  maker_fee_micro bigint not null, taker_fee_micro bigint not null,
  ts timestamptz not null default now()
);
create index on trades (market_id, ts desc);

create table positions (
  user_id uuid references users, market_id text references markets, outcome text,
  shares integer not null check (shares >= 0), locked_shares integer not null check (locked_shares >= 0),
  cost_micro bigint not null, realized_pnl_micro bigint not null,
  primary key (user_id, market_id, outcome)
);

create table ledger_entries (                                -- double-entry audit trail
  id bigserial primary key,
  txn_id uuid not null, account text not null,               -- 'user:<id>:cash', 'market:<id>:collateral', 'treasury'
  amount_micro bigint not null,                              -- signed; Σ per txn_id = 0
  reason text not null, ref text, ts timestamptz not null default now()
);
create index on ledger_entries (txn_id);

create table auth_nonces (wallet_address text primary key, nonce text not null, message text not null, expires_at timestamptz not null);
create table sessions (token_hash bytea primary key, user_id uuid not null references users, expires_at timestamptz not null);
create table transaction_receipts (
  trade_id bigint primary key references trades,
  signature text not null unique,                            -- duplicate protection
  status text not null, slot bigint, verified_at timestamptz
);
```

In a server implementation, matching would run as **one sequencer per market** (a single writer, as in the worker), committing each order's ledger entries, order updates and trades in one transaction. `SELECT … FOR UPDATE` on the balance row would serialise concurrent submissions from the same user across markets.
