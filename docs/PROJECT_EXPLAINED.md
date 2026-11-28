# PULSE, explained from the ground up

This walkthrough assumes you know some JavaScript and React and are new to trading systems.

## 1. What is a prediction market?

A market asks a YES/NO question: *"Will Bitcoin trade above $98,000 at close?"* You can buy **YES shares** or **NO shares**. When the market resolves, each winning share pays **$1.00** and each losing share pays **$0**.

So if YES costs 56¢, the crowd is saying "about a 56% chance". If you think it's more likely than that, buying YES at 56¢ is a good bet: you pay 56¢ and might receive $1.

## 2. What is an order book?

Nobody sets the price; traders do. The **order book** lists:

- **bids**: "I will buy YES at 54¢, 200 shares"
- **asks**: "I will sell YES at 57¢, 150 shares"

The gap between the best bid (54) and best ask (57) is the **spread**. When someone is willing to pay 57¢, their order **matches** the ask and a **trade** happens.

- A **limit order** says "only at this price or better" and waits in the book if it can't trade now.
- A **market order** says "trade right now at whatever the best prices are".

**Price-time priority:** better prices go first; at the same price, whoever arrived first goes first.

## 3. The YES/NO trick (mint and burn)

Here's the insight that makes binary markets work: **one YES + one NO always pays exactly $1** (one of them wins). So:

- If Alice wants YES at 60¢ and Bob wants NO at 40¢, together they've paid $1. The exchange **mints** a new YES for Alice and a new NO for Bob and holds the $1 as **collateral**.
- If two holders sell YES and NO for a combined $1, the exchange **burns** the pair and pays the collateral back out.

That's why PULSE keeps **one book in YES prices**: "buy NO at 40¢" is the same as "sell YES at 60¢" from the book's point of view.

## 4. Why integers for money?

In JavaScript, `0.1 + 0.2 === 0.30000000000000004`. On an exchange, tiny errors add up and ledgers stop balancing. PULSE stores USDC as **micro-USDC integers** (1 USDC = 1,000,000) and prices as whole cents. Floats appear only when formatting numbers for display.

## 5. How can a website have an exchange with no server?

PULSE runs the exchange in a **Web Worker**: a second JavaScript thread in the browser. The UI thread sends it messages like `placeOrder`, and it sends back results and live updates. Because the worker does the heavy work (matching, bots, saving), the UI stays smooth.

The messages are shaped like a real **WebSocket** API, so the worker could be replaced by a real server without changing the UI.

Data is saved in **IndexedDB** (a database built into the browser), so your balance and orders survive a reload.

## 6. Snapshots, deltas and sequence numbers

When the UI subscribes to an order book, it first gets a **snapshot** (the whole book) and then **deltas** (just the changes). Each message has a **sequence number**: 1, 2, 3…

If the UI receives 5 after 3, it knows it **missed** message 4, so its copy might be wrong. It throws its copy away and asks for a fresh snapshot. That's how the UI can **never silently drift** from the truth. Try it in the System panel: drop 20% of messages and watch the resync counter.

## 7. Where each kind of state lives

- **TanStack Query** caches things you ask for (market list, history) and the portfolio.
- **Live stores** hold fast-changing data (tickers, books). Each component subscribes to exactly the market it shows, so one price change re-renders one card.
- **Zustand** holds UI-only state (in-flight orders, settings, wallet, toasts).
- **The URL** holds filters, so a link reproduces what you saw.

## 8. Things that keep traders from being surprised

- **Preview before you trade:** average price, fee, total, payout, computed from the live book with the same rules as the engine.
- **Slippage guard:** a market order carries a worst acceptable price. If the market moved, the order is rejected instead of filling badly.
- **Idempotency key:** every submission has a unique id. If the network fails and you retry, the exchange recognises the id and won't create a second order.
- **Optimistic UI:** "Submitting…" appears instantly; a cancel hides the order immediately and puts it back if the cancel fails.
- **Offline handling:** trading pauses with a banner; reconnecting restores from fresh snapshots.

## 9. Fees

PULSE uses YeNo's published formula: `fee = shares × rate × price × (1 − price)`. The `price × (1 − price)` part is largest at 50¢ (most uncertain) and tiny near 1¢ or 99¢. **Makers** (orders that rest in the book) and **takers** (orders that trade immediately) can have different rates.

## 10. Wallets and Solana

A Solana wallet (like Phantom) holds a private key; PULSE never sees it. PULSE uses:

- **Sign-In With Solana:** the exchange creates a one-time message with a random **nonce**; your wallet signs it; the exchange checks the signature with the public key. The nonce expires in 5 minutes and can't be reused, so a stolen signature can't be replayed.
- **Devnet receipts:** your wallet sends a tiny Devnet transaction containing a **memo** with a hash of your trade. The exchange then looks the transaction up on Devnet and checks it is confirmed, signed by you, uses the Memo program and has the exact text. This proves you attested to the trade. It is *not* settlement: PULSE trades are simulated.

## 11. Testing

- **Unit tests** check each engine rule.
- **Property-based tests** throw hundreds of random order sequences at the engine and check that money is never created or destroyed.
- **Component tests** render the trade ticket and check what a trader sees.
- **End-to-end tests** drive a real browser through whole journeys, including going offline and connecting a test wallet.
- **axe** checks accessibility automatically.

## 12. Glossary

| Term | Meaning |
|---|---|
| Bid / ask | best price someone will buy / sell at |
| Spread | ask − bid |
| Maker / taker | resting order / order that trades immediately |
| Fill / partial fill | (part of) an order traded |
| IOC | immediate-or-cancel: trade what you can now, cancel the rest |
| Collateral | money held to pay winners |
| Mark price | price used to value open positions |
| Realized / unrealized P&L | profit locked in by selling or settlement / profit on paper |
| Void | market cancelled; stakes refunded |
| Nonce | number used once (replay protection) |
