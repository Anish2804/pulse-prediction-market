# Security

This is a documented review of the controls in the code, not a claim that the system is fully secure. No real funds exist; the multi-user server has not been penetration-tested or run in production.

## Threat model

| Asset | Threat | Control | Where |
|---|---|---|---|
| Identity | Forged or replayed sign-in | Server-built SIWS message (domain, URI, `Chain ID: devnet`, nonce, issued/expiry); 128-bit nonce, **5-minute expiry, deleted on first use**; exact-message match; Ed25519 verification against the address's public key; sign-in rate limit | `src/server/auth.ts`, `core.ts` |
| Identity | Signing for another site | Server mode: `origin` must be in `PULSE_ALLOWED_ORIGINS`. Client: the wallet is asked to sign only if the message names this host and this address. | `core.ts`, `features/wallet/wallet.ts` |
| Sessions | Theft from storage or a DB dump | Random 256-bit bearer tokens; only **SHA-256(token)** is stored (memory, checkpoints, `sessions` table); 24 h expiry; logout revokes; `sessionStorage` (tab-scoped) on the client | `auth.ts`, `store.ts` |
| Authorization | Acting on others' orders or data | Every account-scoped RPC uses the connection's bound account; cancel/replace check ownership; receipts require a session matching the account; per-account read models only; account deltas only go to that account's sessions (tested) | `core.ts`, `core.test.ts` |
| Ledger | Double spend, duplicates | Reserve-before-match; single-writer engine; idempotency key enforced in engine **and** by a unique index; journaled double-entry ledger; invariants verified after recovery | `engine/`, `migrations/` |
| Input | Malformed or hostile messages | zod schemas for every client message and RPC params (strict objects, integer ranges, channel regex, base58 formats); engine re-validates business rules; 16 KB WebSocket cap; REST accepts no bodies | `schemas.ts`, `app.ts` |
| Injection | SQL injection | All SQL is parameterised (`$1…`); no string-built values; cursors decoded and validated | `server/` |
| Abuse | Flooding | Token buckets per account (orders 12 burst / 6 s⁻¹; all RPCs 120 / 60 s⁻¹; sign-in nonces); 20 WebSocket connections per IP; 64 subscriptions per connection; slow-consumer disconnect; faucet limit | `core.ts`, `app.ts` |
| Browser | Cross-site WebSocket hijacking | `Origin` allowlist on upgrade (403 otherwise) | `app.ts` |
| Browser | XSS | React escaping only, no `dangerouslySetInnerHTML`; CSP: `script-src 'self'`, `connect-src` limited to the exchange, Coinbase feed and Devnet RPC, `object-src 'none'` | `vite.config.ts` |
| HTTP | Header-based attacks | `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` on API responses, `nosniff`, `no-referrer`, HSTS, `no-store`; nginx adds `X-Frame-Options: DENY` and `frame-ancestors` for the web app | `app.ts`, `deploy/` |
| Wallet | Key exposure, wrong network | No private keys requested or stored; only `signMessage` for sign-in and a memo-only transaction for receipts; receipts refused unless the wallet supports Solana Devnet | `features/wallet/` |
| Receipts | Fake attestations | On-chain check: confirmed, not failed, signed by the session's wallet, Memo program, exact memo `PULSE receipt v1 \| trade <id> \| sha256 <hash>`; one receipt per trade and per signature (unique index) | `receipts.ts` |
| Errors and logs | Information leakage | Errors are code + human message; unexpected errors become `INTERNAL`; JSON logs redact keys matching token/signature/secret/password/authorization/cookie | `core.ts`, `server/log.ts` |
| Supply chain | Vulnerable or malicious dependencies | Lockfile + `npm ci`; `npm audit --omit=dev --audit-level=high` in CI; Dependabot (npm, actions, docker) | `.github/` |
| Secrets | Leaks | No secrets in the repository; compose has **no default database password**; gitleaks scans full history in CI; `.env*` ignored | `.github/workflows/ci.yml` |
| CI | Over-privileged workflow | `permissions: contents: read` by default; Pages write only in the deploy job | `ci.yml` |

## Review findings fixed during this work

- Session tokens were stored in plain form in memory and snapshots. Now only SHA-256 hashes are stored.
- RPC params were cast, not validated. Now zod validates every boundary, with `BAD_REQUEST` on failure.
- Anonymous connections could reach account-scoped RPCs. Server mode now requires a bound account.
- Demo controls (force-resolve, intensity) were callable by anyone. They are forbidden on a server unless explicitly enabled.
- nginx security headers were silently dropped by location-level `add_header`. They are now included per location (caught by the CI smoke test).
- The confirm dialog initially focused the close button, so Enter cancelled (accessibility/safety). Fixed.

## Known gaps

- Bearer tokens over WebSocket messages, not `HttpOnly` cookies. On a real deployment, terminate TLS (WSS) and consider cookie sessions with `SameSite=Strict`.
- Rate limits are in-memory per process (fine for one sequencer; multi-instance would need shared state).
- GitHub Pages cannot send headers; the demo relies on the CSP `<meta>` tag (no `frame-ancestors`).
- In demo mode the "server" runs in the user's own browser, so a user can tamper with their own simulated exchange. This is acceptable only because nothing is shared.
- No external penetration test, no WAF, no formal threat-model review by a second person.

## Reporting

Please open a GitHub issue.
