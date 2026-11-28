# Interview guide

Short, defensible answers about PULSE's design, each pointing to the code.

## Product & role fit

**Why build this for a Website Development role rather than a backend project?**
The role owns "market pages, portfolio, and the shared components underneath" with "speed, accessibility, and state that does not surprise people". PULSE spends its complexity there: the ticket, book, portfolio and real-time state. The exchange exists so those surfaces handle real, continuously changing data instead of mocks.

**What did you take from YeNo, and what did you invent?**
See [YENO_ALIGNMENT.md](YENO_ALIGNMENT.md). From public pages: the fee formula and rates, $4–$50 limits, dollar-amount market orders, portfolio tabs, the Resolution tab, void refunds, Live/Up/Down/Leaderboard. Invented and labelled: the matching internals, round length, price source, receipts. YeNo's developer docs had no API, so the protocol is mine.

## Architecture

**Why a Web Worker instead of a backend?**
It's fully functional for any visitor with zero hosting, and it proves the main-thread-free design. The protocol is WebSocket-shaped, so moving it to a server is a transport swap (`Transport` interface). The trade-off is that each browser has its own exchange, which is disclosed.

**How do you keep the UI consistent with the exchange?**
Snapshot + sequenced deltas per channel. A duplicate is ignored; a gap triggers a resubscribe and a fresh snapshot (`exchangeClient.ts`). Offline fails pending RPCs and pauses trading; reconnect resyncs every channel. There are unit tests and an E2E for each.

**Where does each kind of state live and why?**
Request/response → TanStack Query; streaming → external stores with `useSyncExternalStore` (per-key subscriptions); account stream → merged into the Query cache so every portfolio consumer shares one source; UI-only → Zustand; filters → URL. Money logic only in the engine.

## Trading engine

**Explain mint/burn.**
YES + NO always pays $1, so a YES buyer at x and a NO buyer at 100 − x jointly fund one new pair and $1 goes into collateral. Two sellers do the reverse. One YES-priced book holds all four intents. Invariant: collateral = $1 × YES = $1 × NO.

**How do you prevent double spending?**
Reserve before matching: BUY locks `shares × (limit + worst-case fee)`, SELL locks shares. All mutations run on one thread, which is the single-writer model a per-market sequencer uses. Property tests check that locked = Σ reservations after every random step.

**Why reserve at the higher of maker/taker fee?**
A resting order's role isn't known until it fills. Per-share reservation is monotonic in price, so any fill at an equal or better price costs ≤ what was reserved; the engine asserts it.

**How does idempotency work end to end?**
The ticket generates `clientOrderId` once per submission. The engine maps `(account, clientOrderId)` to the order. After `TIMEOUT`/`DISCONNECTED` the ticket keeps the same key (the order may have landed); after a business rejection it rotates it.

**Cancel/fill race?**
Single-threaded processing means one wins. If the fill wins, the cancel returns `ORDER_NOT_CANCELLABLE` and the optimistic removal rolls back.

**How would you scale it on a server?**
One sequencer per market (partition by market id), an append-only event log as the source of truth, ledger entries in the same DB transaction as order/trade rows, balance rows locked `FOR UPDATE` for cross-market user balance, and fan-out via pub/sub (Redis) to WebSocket gateways that keep per-client sequence numbers.

## Performance

**What actually made it fast?**
Measured: server-side coalescing (≤ 1 delta/channel/100 ms) plus per-key subscriptions and memo rows hold ~58–59 fps under stress on a 4×-throttled CPU. Client frame batching measured as no significant difference *because* of the coalescing, and I reported it that way ([PERFORMANCE.md](PERFORMANCE.md)).

**Biggest Lighthouse win?**
CLS 0.958 → 0.038 on desktop. The cause was the scrollbar appearing after data loaded and shifting centred containers; fixed with `scrollbar-gutter: stable`. On mobile, the late-inserted live rail now reserves its height.

**Bundle?**
Route splitting, chart lazy-loaded with the market page, Solana SDK loaded only for the wallet page or when recording a receipt. Initial JS went from 151.1 to 138.6 KB gzip by moving the SDK out of the entry's preload graph.

**Why does the chart not use React state for live points?**
It subscribes to the ticker store and calls `series.update()` inside `requestAnimationFrame`, so live points never schedule React renders.

## Accessibility

**What did automated testing catch?**
Contrast failures in three tokens, label/name mismatch on card buttons (breaks voice control), a colour-only link, and `role="img"` around focusable chart internals. All were fixed; axe now reports zero serious/critical issues across six pages in CI.

**How are fills announced?**
Toasts use `role="status"` (polite); failures use `role="alert"`. Validation messages sit in an `aria-live` region referenced by `aria-describedby`.

## Security

**How is SIWS replay prevented?**
The server builds the message; the nonce is random, expires in 5 minutes and is deleted on first use. The exact message must match, and the signature is verified with Ed25519 against the address's public key. Tests cover replay, tampering, wrong key and expiry.

**What do you verify for a receipt?**
Confirmed and not failed, signed by the session's wallet, a Memo-program instruction, the exact expected memo (trade id + SHA-256 of canonical trade fields), and uniqueness per trade and signature.

**What's weak about the browser-only model?**
A user can tamper with their own exchange. That's fine for single-player, not for shared state; moving `ExchangeServer` server-side makes the controls authoritative.

## Testing

**Why property-based tests?**
Example tests check the cases I thought of; fast-check generates the ones I didn't. Asserting conservation after every step of random flows gives high confidence the ledger can't leak.

**How do you test wallets without a wallet?**
A test wallet that implements the Wallet Standard registration protocol with WebCrypto Ed25519 keys, plus mocked Devnet RPC. Every PULSE code path runs for real; only the chain is mocked. It even caught a verifier correctly rejecting a malformed memo.

## What I'd do next

1. Move `ExchangeServer` to Node + `ws` with PostgreSQL ([DATA_MODEL.md](DATA_MODEL.md)) so users trade with each other.
2. Virtualise long tables once they exceed a few hundred rows.
3. Manual screen-reader passes (NVDA, VoiceOver) and 200% zoom checks.
4. Real-user monitoring: send Web Vitals to an endpoint instead of only showing them in the System panel.
