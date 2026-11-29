# PULSE, explained from the ground up

For someone who knows JavaScript and React and is new to trading systems.

## 1. Prediction markets

A market asks a YES/NO question ("Will Bitcoin trade above $61,000 at close?"). You buy **YES** or **NO** shares. At resolution a winning share pays **$1.00** and a losing share **$0**. If YES costs 56¢, the crowd is saying "about 56%". Buying YES at 56¢ is a bet that the true chance is higher.

## 2. The order book

Prices come from traders. **Bids** are offers to buy ("YES at 54¢, 200 shares"); **asks** are offers to sell ("YES at 57¢"). The gap between the best bid and best ask is the **spread**. A **limit order** says "only at this price or better" and waits in the book; a **market order** says "now, at the best available prices". Better prices match first; at equal prices, the earlier order goes first (**price-time priority**). A trade happens at the price of the order that was already waiting (the **maker**); the arriving order (the **taker**) gets any improvement.

## 3. Mint and burn

One YES plus one NO always pays exactly $1. So when Alice wants YES at 60¢ and Bob wants NO at 40¢, the exchange **mints** a new pair and holds the $1 as **collateral**. When two holders sell YES and NO for a combined $1, the pair is **burned** and the collateral paid out. That's why PULSE keeps a single book in YES prices: "buy NO at 40¢" is the same as "sell YES at 60¢" from the book's point of view.

## 4. Money without floats

`0.1 + 0.2 !== 0.3` in JavaScript. On an exchange, tiny errors break the books, so PULSE stores USDC as integer **micro-USDC** (1 USDC = 1,000,000) and prices as whole cents.

## 5. The ledger: every dollar has a from and a to

Balances never change by direct assignment. Every change is a **transfer** between two named accounts: from Alice's `locked` funds to `clearing`, from `clearing` to the market's `collateral`, and so on. Each transfer is written to a **journal**. This is **double-entry bookkeeping**: money can only move, never appear or vanish. A function, `checkInvariants`, proves the books balance: all money equals all deposits, YES shares equal NO shares, and reservations match open orders. Tests run it after every step of thousands of random order sequences.

## 6. Commands and replay

Everything that changes the exchange is a **command** (place order, cancel, resolve, …). The engine is **deterministic**: the same commands in the same order always produce the same state. So saving the list of commands is enough to rebuild everything. Replaying them is how the server recovers after a crash.

## 7. Two ways to run the same exchange

- **Demo mode (the live website):** the exchange runs in a **Web Worker**, a background thread in your browser. You trade against bots, and the data stays in your browser (IndexedDB).
- **Server mode:** the same exchange code runs in **Node.js**, and browsers connect over **WebSockets**. Everyone who signs in shares one exchange and can trade with each other. Data is stored in **PostgreSQL**.

The browser app is identical in both; it only swaps how it sends messages.

## 8. How the server saves data safely

Every ~20 ms, the server writes everything that happened (the commands, the journal and the updated tables) in **one database transaction**. You only get "order placed" back after that transaction commits, so an acknowledged order is never lost. If a write ever fails, the server stops on purpose instead of continuing with memory the database doesn't have. On restart it loads the last **checkpoint** and replays the commands after it.

## 9. Live updates without drift

When the app subscribes to an order book it receives a **snapshot**, then numbered **deltas** (1, 2, 3…). If it ever sees 5 after 3, it knows it missed something, throws its copy away and asks for a fresh snapshot. Over WebSockets the app also sends heartbeats, and if the connection dies it reconnects on its own with growing delays (**exponential backoff with jitter**) and resynchronises everything.

## 10. Keeping the screen fast

The exchange works on another thread or machine. It bundles changes into at most one message per stream every 100 ms. The app applies messages once per animation frame, and each component subscribes to exactly the data it shows: a price change in one market re-renders one card. Heavy code (charts, the Solana SDK) loads only when needed.

## 11. Not surprising the trader

- **Preview:** average price, fee, total and payout, computed by the same rules as the engine.
- **Slippage guard:** a market order won't fill worse than your limit; it's rejected instead.
- **Idempotency key:** a retried submission can never create a second order.
- **Atomic replace:** editing an order cancels and re-places it in one step; if the new order is rejected, the original stays exactly as it was.
- **Clear states:** loading, empty, error, offline and signed-out states everywhere; trading pauses when disconnected.
- **Notifications:** the exchange tells you explicitly when one of your resting orders fills.

## 12. Wallets

PULSE never sees your private key. **Sign-In With Solana:** the server creates a one-time message with a random **nonce** (valid 5 minutes, usable once), your wallet signs it, and the server verifies the signature. **Devnet receipts:** your wallet sends a tiny Devnet transaction containing a memo with your trade's fingerprint (a SHA-256 hash), and the server checks it on-chain. It's proof you attested to a trade, **not** a payment.

## 13. Testing

- **Unit tests:** each engine rule.
- **Property-based tests:** thousands of random order sequences; the books must always balance, and replay must reproduce the state.
- **Integration tests:** a real server with real PostgreSQL, including restarts, crashes and 100 simultaneous orders.
- **End-to-end tests:** real browsers, including two separate browsers trading with each other, keyboard-only trading, and accessibility scans.

## Glossary

| Term | Meaning |
|---|---|
| Bid / ask / spread | best buy price / best sell price / the gap |
| Maker / taker | resting order / order that trades immediately |
| IOC / GTC | immediate-or-cancel / good-till-cancelled |
| Collateral | money held to pay winners ($1 per YES/NO pair) |
| Mark price | price used to value open positions |
| Realized / unrealized P&L | locked-in profit / profit on paper |
| Void | market cancelled; stakes refunded |
| Journal | the list of every money transfer |
| Group commit | saving many small changes in one database transaction |
| Checkpoint | a saved copy of the whole state at one point in the command log |
| Nonce | a number used once (prevents replay) |
