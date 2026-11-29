# Trading engine and ledger

`src/engine/exchange.ts`: a central limit order book and journaled ledger for binary YES/NO markets. Trading is simulated: balances are demo USDC and nothing settles on-chain.

## Units

| Quantity | Representation |
|---|---|
| Price | integer cents, 1–99 |
| USDC | integer micro-USDC (1 USDC = 1,000,000); amounts are JS safe integers, checked |
| Shares | integer |
| Payout | 100¢ per winning share, 0 per losing share |

Floating point is used only for display and the simulation's fair-value models, never for balances.

## One book, four intents

Each market has one ladder priced in YES cents (an array 1..99 of FIFO queues):

| Intent | Side | Book price |
|---|---|---|
| BUY YES @ p | BID | p |
| SELL NO @ q | BID | 100 − q |
| BUY NO @ q | ASK | 100 − q |
| SELL YES @ p | ASK | p |

| Bid × Ask | Effect | Collateral |
|---|---|---|
| BUY YES × BUY NO | **mint**: a new YES+NO pair | +$1 per pair |
| SELL NO × SELL YES | **burn**: the pair is destroyed | −$1 per pair |
| BUY YES × SELL YES | YES changes hands | — |
| SELL NO × BUY NO | NO changes hands | — |

## Matching rules

1. **Price-time priority**: best price first, then arrival sequence.
2. **Maker price**: trades execute at the resting order's price; the taker keeps any improvement.
3. **Limit orders** match what crosses and rest the remainder (good-till-cancelled).
4. **Market orders** are immediate-or-cancel. BUY is sized by a dollar amount including fees; SELL by shares. An optional worst price (the ticket's slippage limit) rejects with `PRICE_MOVED` instead of filling worse. Market orders are not cancellable.
5. **Self-trade prevention**: if an order would hit the same account's resting order, the resting order is cancelled and matching continues.
6. **Reserve before match**: BUY reserves `shares × (limit + worst-case fee per share)`; market BUY reserves its budget; SELL locks shares. A second order cannot use reserved funds.
7. **Order size**: $4 minimum, $50 maximum per order (bots exempt). Selling an entire position is exempt from the minimum.
8. **Idempotency**: `(account, clientOrderId)` identifies an order; a duplicate returns the original with `duplicate: true` and changes nothing.
9. **Replace** (`replaceOrder`): one atomic command that cancels a resting limit order and places its replacement (new price and/or size). The replacement gets new time priority and may match immediately. If the replacement is rejected, the state is restored exactly, including the original's queue position. Idempotent on the replacement's `clientOrderId`.

## Fees

`fee = shares × rate × p × (1 − p)`, charged at match time to each side at its role's rate (maker/taker) and its own outcome price, rounded up to the micro-USDC: `ceil(shares × bps × c × (100 − c) / 100)`. Rates by category (taker / maker): Crypto 8%/5%, Sports 6%/5%, Finance 5%/5%, Politics 5%/5%, Economics 6%/5%, Culture 6%/5%, Weather 6%/5%, Tech 5%/5%, Geopolitics 1%/5%, Other 6%/5%. Reservations use the higher of the two rates because a resting order's role is unknown until it fills.

## The ledger

Every balance change is a call to `move(from, to, amount, reason, txn)`, a journaled transfer between two ledger accounts:

| Ledger account | Meaning | Backed by |
|---|---|---|
| `cash:<account>` | spendable USDC | `Account.cashMicro` |
| `locked:<account>` | USDC reserved by live BUY orders | `Account.lockedMicro` |
| `collateral:<market>` | $1 per outstanding YES/NO pair | `collateralMicro[market]` |
| `world` | outside money (initial balances, deposits) | `−depositedMicro` |
| `clearing` | transient account inside one trade | must be 0 after every command |

Because every movement is a transfer, the books are double-entry by construction. A trade journals, for example:

| Transfer | Reason |
|---|---|
| `locked:alice → clearing` (price + fee) | fill |
| `locked:alice → cash:alice` (unused reservation) | release |
| `locked:bob → clearing` | fill |
| `clearing → collateral:m` ($1 × shares) | mint |
| `clearing → cash:treasury` (maker + taker fees) | fee |

Entries carry a transaction id (trade id, `cmd:<seq>`, `settle:<market>`, `void:<market>`) and the command sequence number. The journal counter is part of the state, so recovery continues the numbering exactly.

## Financial invariants

`checkInvariants(state)` verifies, from first principles:

1. **Conservation**: Σ(cash + locked) over all accounts + Σ collateral = `depositedMicro`. Money only enters through `createAccount`/`deposit` and never leaves.
2. **No negative balances** (the treasury may fund void shortfalls).
3. **Reservations**: each account's locked cash = Σ `reservedMicro` of its live BUY orders.
4. **Share locks**: each position's locked shares = unfilled shares of its live SELL orders.
5. **Collateral**: in every open market, YES outstanding = NO outstanding = collateral / $1.
6. **Clearing**: the clearing account is 0 after every command (asserted inside the engine).

Assumptions: amounts stay below 2^53 micro-USDC (≈ 9 billion USDC); prices are whole cents; one command runs at a time.

How they are verified:

| Check | Where |
|---|---|
| Invariants after **every step** of random order flows (fast-check) | `exchange.property.test.ts`, `ledger.test.ts` |
| Balances rebuilt **from the journal alone** equal stored balances; fees journaled exactly once | `ledger.test.ts` (300 random flows incl. deposits, replaces, settlement) |
| Replay of the command log reproduces identical state | `ledger.test.ts` (200 runs) |
| Crash at a random point → checkpoint + remaining log = uninterrupted state | `ledger.test.ts` (200 runs) |
| SQL: Σ journal per ledger account = `accounts` table = memory | `server/app.test.ts` on PGlite and PostgreSQL 17 |
| Invariants after a simulated hour of bots, rounds and matches | `server.test.ts` |
| Invariants after recovery, before the server accepts traffic | `server/app.ts` (refuses to start otherwise) |

## Positions and P&L

Per (account, market, outcome): `shares`, `lockedShares`, `costMicro` (cost basis, excluding fees), `realizedPnlMicro` (including fees), `feesPaidMicro`.

- Buy: shares += n, cost += n × price, realized −= fee.
- Sell: removed cost = round(cost × n / held) (average cost); realized += proceeds − removed − fee.
- Unrealized = held × mark − cost, where mark = midpoint if the spread ≤ 10¢, else the last trade.

## Lifecycle

| Command | Effect |
|---|---|
| `closeMarket` | cancels resting orders (`MARKET_CLOSED`), releases reservations |
| `resolveMarket(outcome)` | `collateral → cash` of $1 × winning shares; losers settle at $0; collateral ends at 0 |
| `voidMarket(reason)` | refunds each holder's cost basis; the treasury absorbs any surplus or shortfall so collateral ends at 0 |

Crypto markets are only created once the price feed has a real price, and are voided (threshold markets replaced) if the feed switches between live and simulated. Up/Down rounds also void if the feed is stale at round end.

## Failure handling

- **Validation before mutation**: rejected commands leave state, journal and events untouched (tested).
- **Cancel/fill race**: the first command wins; the cancel returns `ORDER_NOT_CANCELLABLE`; the UI rolls back its optimistic change.
- **Duplicate submission**: idempotency key, enforced by the engine and by a unique index in PostgreSQL.
- **Persistence failure**: crash-only; see [DATA_MODEL.md](DATA_MODEL.md#recovery).
