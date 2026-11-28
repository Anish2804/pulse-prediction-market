# Alignment with YeNo's public product

Researched on 2026-11-29 from yeno.market (home, /about, /terms, /updown, /live, /leaderboard, /rewards), guide.yeno.trade and docs.yeno.trade. docs.yeno.trade published no API documentation at that time, so **PULSE's API is its own design**, not a copy of YeNo's.

## Verified from public pages → implemented

| YeNo (public) | PULSE |
|---|---|
| YES/NO questions on sports, crypto, politics and more; prices 0–$1; winning share pays $1 | Same; categories Crypto, Football, Cricket, Politics, Stocks, Weather, Culture |
| Peer-to-peer central limit order book ("not the house") | CLOB with bot liquidity, clearly labelled |
| Prices shown in cents as probability (56¢ ≈ 56%) | Same everywhere |
| Limit order: price + shares, rests until matched or cancelled; USDC locked | Same; locked funds shown in Portfolio |
| Market order: dollar amount, fills in seconds, not cancellable | Same (IOC, budget includes fees) |
| Quick-trade buttons buy Yes/No at the best price | Card Yes/No buttons → quick-trade dialog |
| Min $4, max $50 per order | Enforced in engine and ticket |
| Fee = shares × rate × price × (1 − price), at match time; per-category maker/taker table | Same formula and rates |
| Fees always shown in the trading UI | Preview shows fee before every order |
| Exit anytime: sell before resolution | *Exit* on Active positions |
| Portfolio: Overview (total value, all-time P&L, available USDC, promo credit), Open, Active (live P&L, Exit), Closed, Activity | Same tabs and figures |
| Per-market positions tab | *Your positions* tab on market pages |
| Resolution tab with source and rules; settles from pre-defined sources | *Resolution* tab (source, rules, edge cases) |
| Cancelled/void markets refund stakes | Void → stake refund, shown in Closed and Activity |
| Bottom nav Home, Live, Up/Down, Portfolio | Same on mobile |
| Up/Down BTC & ETH markets on a short clock | 5-minute BTC/ETH rounds |
| Live page: in-play markets with real-time prices | Live page with simulated in-play football |
| Leaderboard by volume and profit | Toggle Profit / Volume |
| Built on Solana; USDC; wallet login incl. Phantom | Wallet Standard (Phantom and others), SIWS, Devnet |

## Not public → PULSE decisions (labelled in the UI)

- Matching engine internals, self-trade prevention, reservation model, average-cost P&L.
- Up/Down round length (5 min), price source (Coinbase public ticker with simulated fallback), void rules.
- Sell-all exemption from the $4 minimum.
- Devnet memo receipts (a demonstration of wallet signing + verification; YeNo settles on-chain itself).

## Deliberately not built

- Card/fiat deposits, cross-chain deposits, embedded wallets and social login (need real payment and custody infrastructure). A simulated demo deposit stands in.
- Rewards and referrals (mechanics are not public).
- Real-world event outcomes: every non-crypto market is fictional, to avoid presenting fabricated real results.

PULSE does not use YeNo's name, logo or visual identity in its own branding.
