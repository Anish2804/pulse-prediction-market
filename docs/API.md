# API: wire protocol

Types live in [`src/server/protocol.ts`](../src/server/protocol.ts). Messages are structured-cloned over `postMessage` today; over a real socket they would be the same objects as JSON.

## Envelope

```ts
// client → server
{ t: 'rpc',   id: number, method: RpcMethod, params: unknown }
{ t: 'sub',   channel: Channel }
{ t: 'unsub', channel: Channel }

// server → client
{ t: 'ready', serverTime: number, restored: boolean }       // handshake; client derives clock offset
{ t: 'res',   id, ok: true,  result }
{ t: 'res',   id, ok: false, error: { code, message } }
{ t: 'snap',  channel, seq: 1, data }                        // full state
{ t: 'delta', channel, seq: n, data }                        // n = previous + 1
```

**Client rules:** ignore `seq ≤ last` (duplicate); on `seq > last + 1` (gap), unsubscribe and resubscribe, which yields a fresh snapshot. RPCs time out after 10 s (`TIMEOUT`); going offline fails pending RPCs (`DISCONNECTED`).

## RPC methods

| Method | Params | Result | Notes |
|---|---|---|---|
| `listMarkets` | – | `MarketSummary[]` | market + ticker + trade count + open interest |
| `getMarket` | `{ idOrSlug }` | `{ summary, fees: { takerBps, makerBps } }` | `MARKET_NOT_FOUND` |
| `getHistory` | `{ marketId, range: '1H'\|'6H'\|'1D'\|'1W'\|'ALL' }` | `{ points, candles }` | points downsampled to ≤ 600 |
| `placeOrder` | `PlaceOrderInput` | `{ order, fills, duplicate }` | rate-limited 12 burst / 6 per s; `clientOrderId` 8–64 chars required |
| `cancelOrder` | `{ orderId }` | `Order` | owner only; limit orders that are OPEN/PARTIAL |
| `cancelAll` | `{ marketId? }` | `{ cancelled }` | |
| `getPortfolio` | – | `PortfolioSnapshot` | account, positions (with marks), open orders, history, activity, totals |
| `deposit` | `{ amountMicro }` | `Account` | demo USDC, $5–$10,000 |
| `leaderboard` | `{ by: 'pnl'\|'volume' }` | `LeaderboardRow[]` | market makers excluded |
| `authNonce` | `{ address, origin }` | `{ nonce, message, expiresAt }` | server-built SIWS message |
| `authVerify` | `{ address, message, signature: number[] }` | `Session` | Ed25519; nonce single-use |
| `authSession` | `{ token }` | `Session \| null` | |
| `authLogout` | `{ token }` | `{ ok }` | |
| `receiptPayload` | `{ tradeId }` | `{ memo, tradeHash }` | own trades only |
| `registerReceipt` | `{ token, tradeId, signature }` | `Receipt` | requires session; verifies on Devnet |
| `listReceipts` | – | `Receipt[]` | |
| `setIntensity` | `{ intensity }` | – | demo control |
| `forceResolve` | `{ marketId, outcome: 'YES'\|'NO'\|'VOID' }` | – | demo control |
| `stats` | – | `ServerStats` | tick time, events/s, messages/s, trades/min |

### `PlaceOrderInput`

```ts
{ clientOrderId: string; marketId: string; outcome: 'YES'|'NO'; side: 'BUY'|'SELL'; type: 'LIMIT'|'MARKET';
  price?: number;        // LIMIT: required (1–99, own-outcome cents). MARKET: optional worst acceptable price
  shares?: number;       // LIMIT, MARKET SELL
  amountMicro?: number } // MARKET BUY: dollars incl. fees
```

Examples:

```json
{ "clientOrderId": "web-3f1c…", "marketId": "btc-above", "outcome": "YES", "side": "BUY", "type": "MARKET", "amountMicro": 10000000, "price": 55 }
{ "clientOrderId": "web-9a0d…", "marketId": "btc-above", "outcome": "NO",  "side": "BUY", "type": "LIMIT",  "price": 44, "shares": 50 }
```

## Channels

| Channel | Snapshot | Delta |
|---|---|---|
| `ticker` | `Record<marketId, TickerEntry>` (price, bid, ask, 24h change, volume, status, live score) | changed entries only |
| `book:<marketId>` | `{ bids, asks }` all levels, YES-priced | `[{ side, price, shares, orders }]`; `shares: 0` removes the level |
| `trades:<marketId>` | last 60 public trades (`mine` flag, no account ids) | new trades, newest first |
| `account` | `PortfolioSnapshot` | `{ account?, orders?, positions?, activity? }` merged by id |
| `feed` | `{ mode: 'connecting'\|'live'\|'simulated', prices }` | same shape |

At most one delta per channel per 100 ms flush.

## Error codes

| Code | Meaning |
|---|---|
| `MARKET_NOT_FOUND`, `MARKET_NOT_OPEN` | unknown market / closed for trading |
| `INVALID_PRICE`, `INVALID_SIZE` | price not 1–99 integer; shares/amount invalid |
| `BELOW_MIN_ORDER`, `ABOVE_MAX_ORDER` | outside $4–$50 |
| `INSUFFICIENT_BALANCE`, `INSUFFICIENT_SHARES` | cannot cover reservation / not enough shares |
| `NO_LIQUIDITY`, `PRICE_MOVED` | nothing to trade against / only beyond the slippage guard |
| `ORDER_NOT_FOUND`, `ORDER_NOT_CANCELLABLE`, `FORBIDDEN` | cancel errors (incl. cancel-after-fill race) |
| `AUTH_NONCE_INVALID`, `AUTH_MESSAGE_INVALID`, `AUTH_SIGNATURE_INVALID`, `UNAUTHENTICATED` | sign-in failures |
| `RECEIPT_DUPLICATE`, `RECEIPT_INVALID` | receipt registration |
| `RATE_LIMITED` | token bucket empty |
| `INTERNAL` | unexpected error; message never leaks internals |
| `TIMEOUT`, `DISCONNECTED` | client-side transport errors |
