# Trading engine

`src/engine/exchange.ts`: an independently implemented, **simulated** central limit order book for binary markets. It is not YeNo's matching engine (that is not public). Rules taken from YeNo's public pages are marked **[YeNo]**; everything else is a PULSE decision **[PULSE]**.

## Units

| Quantity | Representation |
|---|---|
| Price | integer cents 1–99 (56 = $0.56 ≈ 56%) |
| USDC | integer micro-USDC (1 USDC = 1,000,000), the same 6 decimals as USDC on Solana |
| Shares | integer |
| Payout | 100¢ per winning share **[YeNo]** |

Floats are used only for display and for the simulation's fair-value models, never for balances.

## One book, four intents

Each market has **one** ladder priced in YES cents (an array indexed 1..99, each a FIFO queue of order ids):

| Intent | Book side | Book price |
|---|---|---|
| BUY YES @ p | BID | p |
| SELL NO @ q | BID | 100 − q |
| BUY NO @ q | ASK | 100 − q |
| SELL YES @ p | ASK | p |

When a bid and an ask cross:

| Bid × Ask | Effect | Collateral |
|---|---|---|
| BUY YES × BUY NO | **MINT**: both pay; a new YES+NO pair exists | +$1 per share |
| SELL NO × SELL YES | **BURN**: both deliver; the pair is destroyed | −$1 per share |
| BUY YES × SELL YES | transfer YES | — |
| SELL NO × BUY NO | transfer NO | — |

The YES party trades at x and the NO party at 100 − x, so a mint collects exactly $1 and a burn pays out exactly $1.

**Invariant:** collateral = $1 × YES outstanding = $1 × NO outstanding, in every open market.

## Matching rules [PULSE]

1. **Price-time priority.** Best price first; FIFO within a price (arrival sequence).
2. **Maker price.** Trades execute at the resting order's price; the taker keeps any improvement.
3. **Limit orders** match what crosses, then rest (good-till-cancelled). **[YeNo]** "rests in the book until someone matches it or you cancel."
4. **Market orders** are immediate-or-cancel. BUY is sized by a **dollar amount including fees** **[YeNo]**; SELL by shares. They are not cancellable **[YeNo]**. An optional worst-price guard (the ticket's slippage limit) rejects with `PRICE_MOVED` instead of filling worse.
5. **Self-trade prevention.** If a taker would hit its own resting order, the resting order is cancelled and matching continues.
6. **Reserve before match.** BUY reserves `shares × (limit + worst-case fee per share)`; market BUY reserves the whole budget; SELL locks shares. A second order cannot spend reserved funds, so double spending is impossible by construction.
7. **Order size** **[YeNo]**: $4 minimum, $50 maximum per order (bots are exempt). Selling an **entire** position is exempt from the minimum so leftovers can always exit **[PULSE]**.
8. **Idempotency.** `(account, clientOrderId)` maps to the original order; a duplicate returns it with `duplicate: true` and changes nothing.

## Fees [YeNo]

`fee = shares × rate × p × (1 − p)`, charged at match time to each side at its own role's rate (maker or taker) and its own outcome price. Integer form: `ceil(shares × bps × c × (100 − c) / 100)` micro-USDC. Rates per category (taker/maker): Crypto 8%/5%, Sports 6%/5%, Finance 5%/5%, Politics 5%/5%, Economics 6%/5%, Culture 6%/5%, Weather 6%/5%, Tech 5%/5%, Geopolitics 1%/5%, Other 6%/5%.

Because a resting order may end up as maker or taker, the reservation uses the higher of the two rates. Per-share reservation is monotonic in price, so a fill at a better price never needs more than was reserved. The engine asserts this.

## Positions and P&L

Per (account, market, outcome): `shares`, `lockedShares`, `costMicro` (cost basis of held shares, excluding fees), `realizedPnlMicro` (includes fees paid), `feesPaidMicro`.

- **Buy:** shares += n, cost += n × price, realized −= fee.
- **Sell:** removed cost = round(cost × n / held), realized += proceeds − removed cost − fee (average-cost method).
- **Unrealized** = held × mark − cost, where mark = displayed price (the midpoint if spread ≤ 10¢, otherwise the last trade).

## Lifecycle

| Event | Effect |
|---|---|
| `closeMarket` | cancels all resting orders (reason `MARKET_CLOSED`), releases reservations |
| `resolveMarket(outcome)` | pays $1 × shares to winners from collateral; losers settle at $0 **[YeNo]**; collateral ends at exactly 0 |
| `voidMarket(reason)` | refunds each holder's cost basis **[YeNo]** "full refund of your stake"; the treasury absorbs the difference between collateral and stakes **[PULSE]** |

Crypto markets (threshold and Up/Down) are only created once the feed has a real price, and are voided immediately (threshold markets are replaced) if the source switches between live and simulated. Up/Down rounds also void if the feed is stale (>15 s) at round end. Rounds that ended while the app was closed are voided on startup (the price at that moment is unknowable).

## Concurrency, races and failures

- **Concurrency.** All engine mutations run on one thread (the worker) and each RPC runs to completion before the next. That is the single-writer model a real exchange uses per market (one sequencer). No locks are needed and no interleaving is possible.
- **Cancel/fill race.** Cancelling an order that filled first returns `ORDER_NOT_CANCELLABLE`, and the UI rolls back its optimistic removal.
- **Duplicate submissions.** Handled by idempotency keys; the ticket reuses its key after a `TIMEOUT`/`DISCONNECTED` error, because the order may have arrived.
- **Validation before mutation.** Every rejection path throws before any state changes (tested: state is byte-identical after a `NO_LIQUIDITY` rejection).
- **Persistence failure.** A failed IndexedDB write leaves `dirty = true` and is retried on the next cycle.

## Verification

`checkInvariants(state)` verifies money conservation, non-negative balances, locked cash = sum of live reservations, locked shares = resting sells, and YES = NO = collateral / $1. It runs after **every step** of 600 random fast-check sequences, after an hour of simulated bot trading, and at the end of benchmark runs. See [TESTING.md](TESTING.md).
