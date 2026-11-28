# Security

PULSE holds no real funds and has no server, but it implements the controls a real trading front end and its backend would need, and states plainly where the browser-only design limits them.

## Threat model

| Asset | Threat | Control | Where |
|---|---|---|---|
| Wallet identity | Replayed or forged sign-in | Server-built SIWS message (domain, URI, chain, nonce, issued/expiry); 128-bit random nonce, **5-min expiry, deleted on first use**; Ed25519 verification of the exact bytes against the claimed key | `server/auth.ts` |
| Wallet identity | Phishing: user signs a message that authorises something | The message states it "is not a transaction and costs nothing"; PULSE only ever requests `signMessage` for sign-in and a memo-only transaction for receipts | `server/auth.ts`, `features/wallet/solana.ts` |
| Private keys | Exposure | Never requested, stored or derived. Only public keys and signatures cross the boundary (Wallet Standard). | `features/wallet/*` |
| Sessions | Theft / reuse | Random 256-bit bearer token, 24h expiry, invalidated on logout; stored in `sessionStorage` (tab-scoped) | `server/auth.ts`, `wallet.ts` |
| Receipts | Fake or duplicated attestations | On-chain check: tx confirmed and not failed, **signed by the session's wallet**, contains the **Memo program**, memo text **exactly** `PULSE receipt v1 \| trade <id> \| sha256 <hash>`; one receipt per trade and per signature; session required; own trades only | `server/receipts.ts`, `server.ts` |
| Ledger | Double spend | Funds/shares reserved before matching; single-writer engine; invariants property-tested | `engine/exchange.ts` |
| Ledger | Duplicate submission | Idempotency key per order | engine + ticket |
| Exchange | Order spam | Token-bucket rate limit (12 burst, 6/s) → `RATE_LIMITED` | `server/auth.ts` |
| Inputs | Malformed values | Integer/range validation for price, shares, amount, deposit; address and signature format checks; `clientOrderId` length | engine, server |
| UI | XSS | React escaping only; no `dangerouslySetInnerHTML`; wallet icons rendered as `<img src>` data URIs from the wallet | — |
| Errors | Information leakage | Engine errors carry a code and a human message; unexpected errors become a generic `INTERNAL` ("Your balances are unchanged"); logs contain no tokens or signatures | `server/server.ts` |
| Supply chain | Malicious / vulnerable deps | Small dependency set, exact lockfile, `npm ci` in CI, `npm audit` clean at time of writing | `package-lock.json` |
| Secrets | Leaks to the repo | None exist: no API keys (Coinbase public feed and Devnet public RPC need none); `.env*` ignored | `.gitignore` |

## Limits of the browser-only design (disclosed)

- The "server" runs in the user's own browser, so a user can tamper with **their own** simulated exchange. This doesn't matter for a single-player demo, but it would be unacceptable with shared state. Moving `ExchangeServer` to a real server (see [ARCHITECTURE.md](ARCHITECTURE.md#swapping-in-a-real-backend)) makes every control above authoritative.
- CORS, CSRF and cookie flags are N/A without an HTTP API. On a server: `SameSite=Strict; HttpOnly; Secure` session cookie (or bearer token over WSS), an origin allowlist on the WebSocket upgrade, and a CSP restricting `connect-src` to the exchange, `ws-feed.exchange.coinbase.com` and `api.devnet.solana.com`.
- GitHub Pages can't set custom security headers (CSP, HSTS beyond its defaults).

## Reporting

This is a portfolio project; please open a GitHub issue.
