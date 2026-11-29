# API

Types: [`src/server/protocol.ts`](../src/server/protocol.ts). Runtime validation: [`src/server/schemas.ts`](../src/server/schemas.ts) (zod). The same protocol runs over `postMessage` (demo) and WebSocket JSON (server, `ws://host:8787/ws`).

## WebSocket envelope

```ts
// client → server
{ t: 'rpc',   id: number, method: RpcMethod, params?: object }
{ t: 'sub',   channel: Channel }      // ticker | account | feed | book:<market> | trades:<market>
{ t: 'unsub', channel: Channel }
{ t: 'auth',  token: string }         // bind this connection to a signed-in session
{ t: 'ping',  ts: number }            // heartbeat

// server → client
{ t: 'ready', serverTime, restored, mode: 'demo' | 'server' }
{ t: 'authed', accountId: string | null }
{ t: 'res', id, ok: true, result } | { t: 'res', id, ok: false, error: { code, message } }
{ t: 'snap',  channel, seq: 1, data }
{ t: 'delta', channel, seq, data }    // seq = previous + 1
{ t: 'pong',  ts }
```

Server limits: 16 KB per message, 20 connections per IP, 64 subscriptions per connection, ping every 15 s (dead connections terminated), slow consumers (> 4 MB buffered) disconnected. Browser connections must come from an allowed `Origin`.

Client rules: drop deltas with `seq ≤ last`; on a gap, unsubscribe and resubscribe (fresh snapshot); RPCs time out after 10 s; on disconnect pending RPCs fail with `DISCONNECTED`, and after reconnect every channel is resubscribed.

## RPC methods

| Method | Params | Result | Auth / notes |
|---|---|---|---|
| `listMarkets` | – | `MarketSummary[]` | |
| `getMarket` | `{ idOrSlug }` | `{ summary, fees }` | |
| `getHistory` | `{ marketId, range: 1H\|6H\|1D\|1W\|ALL }` | `{ points, candles }` | points ≤ 600 |
| `placeOrder` | `PlaceOrderInput` | `{ order, fills, duplicate }` | signed in (server); order rate limit |
| `cancelOrder` | `{ orderId }` | `Order` | owner only |
| `replaceOrder` | `{ orderId, clientOrderId, price?, shares? }` | `{ cancelled, placed }` | atomic; owner only |
| `cancelAll` | `{ marketId? }` | `{ cancelled }` | |
| `getPortfolio` | – | `PortfolioSnapshot` | |
| `deposit` | `{ amountMicro }` | `Account` | demo USDC $5–$10,000; server: ≤ $2,000 per 24 h |
| `leaderboard` | `{ by: pnl\|volume }` | `LeaderboardRow[]` | top 100; market makers excluded |
| `authNonce` | `{ address, origin }` | `{ nonce, message, expiresAt }` | origin must be allowed (server) |
| `authVerify` | `{ address, message, signature: number[64] }` | `Session` | binds the connection; creates the account on first sign-in |
| `authSession` / `authLogout` | `{ token }` | `Session \| null` / `{ ok }` | |
| `receiptPayload` | `{ tradeId }` | `{ memo, tradeHash }` | own trades |
| `registerReceipt` | `{ token, tradeId, signature }` | `Receipt` | session must match account; verified on Devnet |
| `listReceipts` | – | `Receipt[]` | own receipts (server) |
| `setIntensity`, `forceResolve`, `resetDemo` | – | – | demo controls; **forbidden on a server** unless `PULSE_DEMO_CONTROLS=1` |
| `stats` | – | `ServerStats` | |

`PlaceOrderInput`:

```json
{ "clientOrderId": "web-3f1c…", "marketId": "btc-above", "outcome": "YES", "side": "BUY",
  "type": "MARKET", "amountMicro": 10000000, "price": 55 }
```

`price` is required for LIMIT; for MARKET it is the worst acceptable price. `shares` is for LIMIT and MARKET SELL; `amountMicro` for MARKET BUY (includes fees).

## Channels

| Channel | Snapshot | Delta |
|---|---|---|
| `ticker` | all markets: price, bid, ask, 24h change, volume, liquidity ±5¢, status, live score | changed entries |
| `book:<id>` | all levels (YES-priced) | `[{ side, price, shares, orders }]`, shares 0 removes |
| `trades:<id>` | last 60 public trades (`mine` flag) | new trades |
| `account` | `PortfolioSnapshot`, or `null` when signed out | `{ account?, orders?, positions?, activity?, makerFills? }` |
| `feed` | `{ mode, prices }` | same shape |

`makerFills` states explicitly when one of your resting orders filled (order id, price, shares, filled/total), so clients do not have to infer it.

## REST (server mode, read-only)

All responses carry `x-request-id` and strict security headers. Only `GET`/`OPTIONS`; request bodies are rejected (413). CORS is allowed only for configured origins.

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /healthz` | – | liveness |
| `GET /readyz` | – | database reachable and persistence healthy (503 otherwise) |
| `GET /metrics` | Bearer `METRICS_TOKEN` if set | Prometheus text format |
| `GET /api/v1/markets?status=&category=&limit=&cursor=` | – | keyset pagination |
| `GET /api/v1/markets/:idOrSlug` | – | summary + fee rates |
| `GET /api/v1/markets/:id/trades?limit=&cursor=` | – | from PostgreSQL |
| `GET /api/v1/me` | Bearer session token | account + totals |
| `GET /api/v1/me/orders?status=open\|closed\|all` | Bearer | paginated |
| `GET /api/v1/me/activity` | Bearer | paginated |
| `GET /api/v1/me/ledger` | Bearer | your journal entries (`cash:` / `locked:` accounts) |

Paginated responses: `{ "data": [...], "nextCursor": "…" | null }`. Errors: `{ "error": { "code", "message", "requestId" } }`.

## Error codes

`MARKET_NOT_FOUND`, `MARKET_NOT_OPEN`, `INVALID_PRICE`, `INVALID_SIZE`, `BELOW_MIN_ORDER`, `ABOVE_MAX_ORDER`, `INSUFFICIENT_BALANCE`, `INSUFFICIENT_SHARES`, `NO_LIQUIDITY`, `PRICE_MOVED`, `ORDER_NOT_FOUND`, `ORDER_NOT_CANCELLABLE`, `FORBIDDEN`, `AUTH_NONCE_INVALID`, `AUTH_MESSAGE_INVALID`, `AUTH_SIGNATURE_INVALID`, `UNAUTHENTICATED`, `RECEIPT_DUPLICATE`, `RECEIPT_INVALID`, `RATE_LIMITED`, `BAD_REQUEST` (schema validation), `INTERNAL` (never leaks internals), and client-side `TIMEOUT`, `DISCONNECTED`.
