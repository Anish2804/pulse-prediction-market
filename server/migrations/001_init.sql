-- PULSE schema v1.
--
-- Source of truth: `commands` (an append-only log of every state-changing engine command) plus
-- periodic `checkpoints`. Every other table is a projection written in the SAME transaction as
-- the commands that produced it, so projections are never ahead of or behind the log.
-- Money is BIGINT micro-USDC (1 USDC = 1,000,000). Prices are SMALLINT cents 1..99.

-- `json` (not `jsonb`) on purpose: jsonb reorders object keys, and the engine iterates its maps
-- in insertion order (e.g. which order a market close cancels orders in). Replay must see the
-- state exactly as it was written.
create table commands (
  seq        bigint primary key,
  command    json not null,
  created_at timestamptz not null default now()
);

create table checkpoints (
  seq        bigint primary key,
  state      json not null,
  created_at timestamptz not null default now()
);

create table accounts (
  id            text primary key,
  name          text not null,
  is_bot        boolean not null,
  cash_micro    bigint not null,
  locked_micro  bigint not null check (locked_micro >= 0),
  promo_micro   bigint not null default 0,
  volume_micro  bigint not null default 0,
  created_at    timestamptz not null,
  updated_seq   bigint not null,
  -- the treasury may fund void shortfalls; nobody else can go negative
  constraint cash_non_negative check (cash_micro >= 0 or id = 'treasury')
);

create table users (
  wallet_address text primary key check (wallet_address ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  account_id     text not null unique references accounts (id),
  created_at     timestamptz not null default now(),
  last_login_at  timestamptz not null default now()
);

-- Only SHA-256(token) is stored: a database dump contains no usable bearer tokens.
create table sessions (
  token_hash text primary key check (length(token_hash) = 64),
  address    text not null,
  account_id text not null references accounts (id),
  issued_at  timestamptz not null,
  expires_at timestamptz not null
);
create index sessions_expiry on sessions (expires_at);

create table markets (
  id          text primary key,
  slug        text not null unique,
  question    text not null,
  category    text not null,
  kind        text not null check (kind in ('EVENT', 'LIVE', 'UPDOWN')),
  status      text not null check (status in ('OPEN', 'CLOSED', 'RESOLVED', 'VOID')),
  closes_at   timestamptz not null,
  outcome     text check (outcome in ('YES', 'NO')),
  data        jsonb not null,
  updated_seq bigint not null
);
create index markets_status_closes on markets (status, closes_at);

create table orders (
  id              text primary key,
  client_order_id text not null,
  account_id      text not null references accounts (id),
  market_id       text not null references markets (id),
  outcome         text not null check (outcome in ('YES', 'NO')),
  side            text not null check (side in ('BUY', 'SELL')),
  type            text not null check (type in ('LIMIT', 'MARKET')),
  price           smallint not null check (price between 1 and 99),
  shares          bigint not null check (shares >= 0),
  filled_shares   bigint not null check (filled_shares >= 0 and filled_shares <= shares),
  reserved_micro  bigint not null check (reserved_micro >= 0),
  spent_micro     bigint not null check (spent_micro >= 0),
  status          text not null check (status in ('OPEN', 'PARTIAL', 'FILLED', 'CANCELLED', 'REJECTED')),
  cancel_reason   text,
  created_at      timestamptz not null,
  updated_at      timestamptz not null,
  updated_seq     bigint not null,
  unique (account_id, client_order_id)          -- idempotency, enforced by the database too
);
create index orders_account_status on orders (account_id, status, created_at desc);
create index orders_market_live on orders (market_id, price) where status in ('OPEN', 'PARTIAL');

create table trades (
  id               text primary key,
  market_id        text not null references markets (id),
  yes_price        smallint not null check (yes_price between 1 and 99),
  shares           bigint not null check (shares > 0),
  kind             text not null check (kind in ('MINT', 'BURN', 'TRANSFER_YES', 'TRANSFER_NO')),
  taker_outcome    text not null,
  taker_side       text not null,
  maker_order_id   text not null,
  taker_order_id   text not null,
  maker_account_id text not null references accounts (id),
  taker_account_id text not null references accounts (id),
  maker_fee_micro  bigint not null check (maker_fee_micro >= 0),
  taker_fee_micro  bigint not null check (taker_fee_micro >= 0),
  ts               timestamptz not null,
  command_seq      bigint not null
);
create index trades_market_ts on trades (market_id, ts desc, id desc);
create index trades_maker on trades (maker_account_id, ts desc);
create index trades_taker on trades (taker_account_id, ts desc);

create table positions (
  account_id         text not null references accounts (id),
  market_id          text not null references markets (id),
  outcome            text not null check (outcome in ('YES', 'NO')),
  shares             bigint not null check (shares >= 0),
  locked_shares      bigint not null check (locked_shares >= 0),
  cost_micro         bigint not null,
  realized_pnl_micro bigint not null,
  fees_paid_micro    bigint not null check (fees_paid_micro >= 0),
  bought_shares      bigint not null,
  settled            jsonb,
  updated_at         timestamptz not null,
  primary key (account_id, market_id, outcome)
);

-- Double-entry journal: every balance change is a transfer between two ledger accounts.
create table ledger_entries (
  n              bigint primary key,           -- engine journal sequence
  txn            text not null,                -- groups transfers of one event (trade id, cmd:<seq>, settle:<market>)
  debit_account  text not null,                -- money leaves this account
  credit_account text not null,                -- money enters this account
  amount_micro   bigint not null check (amount_micro > 0),
  reason         text not null,
  command_seq    bigint not null references commands (seq),
  ts             timestamptz not null
);
create index ledger_txn on ledger_entries (txn);
create index ledger_debit on ledger_entries (debit_account, n);
create index ledger_credit on ledger_entries (credit_account, n);

create table activity (
  id          text primary key,
  account_id  text not null references accounts (id),
  market_id   text,
  kind        text not null,
  text        text not null,
  amount_micro bigint,
  order_id    text,
  trade_id    text,
  ts          timestamptz not null
);
create index activity_account_ts on activity (account_id, ts desc, id desc);

create table market_resolutions (
  market_id   text primary key references markets (id),
  result      text not null check (result in ('YES', 'NO', 'VOID')),
  reason      text,
  resolved_at timestamptz not null
);

create table transaction_receipts (
  trade_id    text primary key,
  account_id  text not null references accounts (id),
  signature   text not null unique,           -- one receipt per Devnet transaction
  address     text not null,
  memo        text not null,
  trade_hash  text not null,
  status      text not null check (status in ('PENDING', 'VERIFIED', 'FAILED')),
  slot        bigint,
  verified_at timestamptz,
  created_at  timestamptz not null
);
