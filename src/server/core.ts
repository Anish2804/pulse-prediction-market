/**
 * ExchangeCore: the exchange "backend", host-independent.
 *
 * One core owns the Exchange (matching engine + ledger), the Simulator (bots, rounds, matches),
 * wallet auth and receipts. Clients connect as Sessions. The same core runs:
 *   - in a Web Worker with one session (demo mode, `ExchangeServer` in server.ts), and
 *   - in Node behind WebSockets with many sessions and PostgreSQL persistence (server/node/).
 *
 * Fan-out: engine events only mark things dirty. flush() (every 100 ms) computes each changed
 * stream ONCE (ticker entries, book level diffs, new trades) and sends at most one delta per
 * subscribed channel to each session, with per-session sequence numbers. Account streams are
 * per account. All updates are absolute values (set level/entry/row), so a delta that overlaps
 * a snapshot a client just received is harmless to re-apply.
 */

import { Exchange, TREASURY_ID, checkInvariants, createEmptyState, type Command, type EngineHooks, type ExchangeState } from '@/engine/exchange';
import { EngineError, isEngineError } from '@/engine/errors';
import { FEE_SCHEDULE } from '@/engine/fees';
import { MICRO_PER_CENT, MICRO_PER_USDC } from '@/engine/money';
import { FEE_CATEGORY_FOR, type Candle, type Market, type Order, type Position, type PricePoint } from '@/engine/types';
import { Simulator, USER_ID, createSimState, type PriceSource, type SimState } from '@/sim/simulator';
import { RateLimiter, createAuthState, hashToken, issueChallenge, requireSession, revokeSession, verifySignIn, type AuthState } from './auth';
import { assertSignatureFormat, receiptMemo, tradeHash, verifyReceiptOnChain, type FetchLike } from './receipts';
import { ClientMessageSchema, RPC_PARAMS, formatZodError } from './schemas';
import { createMetrics, type Metrics } from './metrics';
import {
  channelKind,
  publicTrade,
  type AccountDelta,
  type BookLevelChange,
  type CandleRange,
  type Channel,
  type ClientMessage,
  type FeedStatus,
  type LeaderboardRow,
  type MarketSummary,
  type PortfolioSnapshot,
  type PositionView,
  type Receipt,
  type RpcError,
  type RpcMethod,
  type RpcMethods,
  type ServerMessage,
  type ServerStats,
  type TickerEntry,
} from './protocol';
import type { Trade } from '@/engine/types';

export const PERSIST_SCHEMA = 4;

export interface PersistedState {
  schema: typeof PERSIST_SCHEMA;
  exchange: ExchangeState;
  sim: SimState;
  auth: AuthState;
  receipts: Record<string, Receipt & { accountId?: string }>;
  faucet?: Record<string, { windowStart: number; totalMicro: number }>;
  savedAt: number;
}

export type Logger = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export interface CoreOptions {
  mode: 'demo' | 'server';
  feed: PriceSource & { mode: FeedStatus['mode']; prices: FeedStatus['prices'] };
  now?: () => number;
  fetchImpl?: FetchLike | undefined;
  restored?: PersistedState | undefined;
  seed?: number;
  /** Engine hooks for durable logging (server mode). */
  hooks?: EngineHooks;
  /** Allow setIntensity / forceResolve / resetDemo. Always true in demo mode. */
  demoControls?: boolean;
  /** Demo USDC credited to a newly signed-in account (server mode). */
  signupGrantMicro?: number;
  /** false = liquidity-only simulation (market makers quote; no bot takes liquidity). */
  simTakers?: boolean;
  logger?: Logger;
  /** Await durability (e.g. PostgreSQL commit) before replying to a mutating RPC. */
  afterMutation?: () => Promise<void>;
  /** Commands logged after the restored checkpoint, replayed before the core starts (recovery). */
  replay?: Command[];
  /** Server mode: origins allowed in sign-in messages (e.g. https://app.example.com). */
  allowedOrigins?: string[];
  /** Durable side effects outside the engine; queued into the same commit as the RPC's commands. */
  onSessionCreated?: (s: { tokenHash: string; address: string; accountId: string; issuedAt: number; expiresAt: number }) => void;
  onSessionRevoked?: (tokenHash: string) => void;
  onReceipt?: (r: Receipt & { accountId: string }) => void;
  /** Order submission rate limit per account (token bucket). */
  orderRate?: { burst: number; perSecond: number };
  /** All-RPC rate limit per account or connection (token bucket). */
  rpcRate?: { burst: number; perSecond: number };
}

const MUTATING: ReadonlySet<RpcMethod> = new Set(['placeOrder', 'cancelOrder', 'replaceOrder', 'cancelAll', 'deposit', 'authVerify', 'authLogout', 'registerReceipt', 'forceResolve']);
const NEEDS_ACCOUNT: ReadonlySet<RpcMethod> = new Set(['placeOrder', 'cancelOrder', 'replaceOrder', 'cancelAll', 'getPortfolio', 'deposit', 'receiptPayload', 'registerReceipt']);
const DEMO_CONTROLS: ReadonlySet<RpcMethod> = new Set(['setIntensity', 'forceResolve', 'resetDemo']);

const RANGE_MS: Record<CandleRange, number> = { '1H': 3_600_000, '6H': 21_600_000, '1D': 86_400_000, '1W': 604_800_000, ALL: Number.POSITIVE_INFINITY };
const BUCKET_MS: Record<CandleRange, number> = { '1H': 60_000, '6H': 300_000, '1D': 900_000, '1W': 3_600_000, ALL: 3_600_000 };
const FAUCET_WINDOW_MS = 24 * 60 * 60_000;
const FAUCET_LIMIT_MICRO = 2_000 * MICRO_PER_USDC;

let sessionCounter = 0;

/** One connected client. */
export class Session {
  readonly id = `s${++sessionCounter}`;
  accountId: string | null;
  readonly subs = new Set<Channel>();
  readonly seq = new Map<Channel, number>();
  closed = false;

  constructor(
    private readonly core: ExchangeCore,
    readonly send: (msg: ServerMessage) => void,
    accountId: string | null,
  ) {
    this.accountId = accountId;
  }

  /** Entry point for every inbound message. Validates before anything else runs. */
  handle(raw: unknown) {
    if (this.closed) return;
    const parsed = ClientMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.core.metrics.invalidMessages.inc();
      const rid = typeof raw === 'object' && raw !== null && 'id' in raw && Number.isInteger((raw as { id: unknown }).id) ? (raw as { id: number }).id : -1;
      if (rid >= 0) this.out({ t: 'res', id: rid, ok: false, error: { code: 'BAD_REQUEST', message: formatZodError(parsed.error) } });
      return;
    }
    const msg = parsed.data as ClientMessage;
    switch (msg.t) {
      case 'sub':
        return this.core.subscribe(this, msg.channel);
      case 'unsub':
        return this.core.unsubscribe(this, msg.channel);
      case 'ping':
        return this.out({ t: 'pong', ts: msg.ts });
      case 'auth':
        return this.core.bindToken(this, msg.token);
      case 'rpc':
        return void this.core.rpc(this, msg.id, msg.method, msg.params);
    }
  }

  nextSeq(c: Channel) {
    const s = (this.seq.get(c) ?? 0) + 1;
    this.seq.set(c, s);
    return s;
  }

  out(msg: ServerMessage) {
    if (this.closed) return;
    this.core.metrics.messagesOut.inc({ t: msg.t });
    this.send(msg);
  }
}

export class ExchangeCore {
  readonly mode: 'demo' | 'server';
  ex: Exchange;
  sim: SimState;
  simulator: Simulator;
  auth: AuthState;
  receipts: Record<string, Receipt & { accountId?: string }>;
  faucet: Record<string, { windowStart: number; totalMicro: number }>;
  readonly metrics: Metrics = createMetrics();
  /** Set on any mutation; hosts use it to decide when to persist snapshots. */
  dirty = false;
  readonly sessions = new Set<Session>();

  private readonly opts: CoreOptions;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly orderLimiter: RateLimiter;
  private readonly rpcLimiter: RateLimiter;
  private readonly authLimiter = new RateLimiter(10, 0.5);
  // Shared, per-flush state
  private sentBooks = new Map<string, Map<string, BookLevelChange>>();
  private sentTicker = new Map<string, string>();
  private tickerVersion = 0;
  private dirtyBooks = new Set<string>();
  private dirtyMarkets = new Set<string>();
  private pendingTrades = new Map<string, Trade[]>();
  private pendingAccounts = new Map<string, AccountDelta>();
  private feedDirty = false;
  private tradeTimes: number[] = [];
  private statsSince = Date.now();

  constructor(opts: CoreOptions) {
    this.opts = opts;
    this.mode = opts.mode;
    this.orderLimiter = new RateLimiter(opts.orderRate?.burst ?? 12, opts.orderRate?.perSecond ?? 6);
    this.rpcLimiter = new RateLimiter(opts.rpcRate?.burst ?? 120, opts.rpcRate?.perSecond ?? 60);
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? (() => {});
    const now = this.now();
    const restored = opts.restored?.schema === PERSIST_SCHEMA ? opts.restored : undefined;
    // Recovery: start from the checkpoint, replay the commands logged after it (with persistence
    // hooks OFF so nothing is re-logged), then attach the hooks for new commands.
    this.ex = new Exchange(restored?.exchange ?? createEmptyState());
    for (const c of opts.replay ?? []) this.ex.apply(c);
    this.replayed = opts.replay?.length ?? 0;
    this.ex.drainEvents();
    this.ex.setHooks(opts.hooks ?? {});
    this.sim = restored?.sim ?? createSimState(now);
    this.auth = restored?.auth ?? createAuthState();
    this.receipts = restored?.receipts ?? {};
    this.faucet = restored?.faucet ?? {};
    this.simulator = new Simulator(this.ex, this.sim, opts.feed, opts.seed ?? now % 100_000);
    this.simulator.takers = opts.simTakers ?? true;
    this.simulator.bootstrap(now, { demoUser: this.mode === 'demo' });
    if (restored) this.simulator.catchUp(now);
    this.ex.drainEvents();
  }

  readonly replayed: number;

  get restored() {
    return this.opts.restored?.schema === PERSIST_SCHEMA || this.replayed > 0;
  }

  // ── Sessions ──────────────────────────────────────────────────────────────────────────

  connect(send: (msg: ServerMessage) => void, accountId: string | null = null): Session {
    const s = new Session(this, send, accountId);
    this.sessions.add(s);
    this.metrics.sessions.set(this.sessions.size);
    this.countAuthed();
    s.out({ t: 'ready', serverTime: this.now(), restored: this.restored, mode: this.mode });
    return s;
  }

  disconnect(s: Session) {
    s.closed = true;
    this.sessions.delete(s);
    for (const c of s.subs) this.dropChannelIfUnused(c);
    this.metrics.sessions.set(this.sessions.size);
    this.countAuthed();
  }

  private countAuthed() {
    let n = 0;
    for (const s of this.sessions) if (s.accountId) n++;
    this.metrics.authedSessions.set(n);
  }

  /** Bind a connection to a signed-in session token (server mode). */
  bindToken(s: Session, token: string) {
    try {
      const session = requireSession(this.auth, token, this.now());
      this.bindAccount(s, this.accountForAddress(session.address));
    } catch {
      this.bindAccount(s, this.mode === 'demo' ? USER_ID : null);
    }
  }

  private bindAccount(s: Session, accountId: string | null) {
    s.accountId = accountId;
    this.countAuthed();
    s.out({ t: 'authed', accountId });
    if (s.subs.has('account')) this.subscribe(s, 'account'); // fresh snapshot for the new identity
  }

  /** Server mode: the trading account for a wallet, created on first sign-in. */
  private accountForAddress(address: string): string {
    if (this.mode === 'demo') return USER_ID;
    if (!this.ex.state.accounts[address]) {
      this.ex.createAccount(address, `${address.slice(0, 4)}…${address.slice(-4)}`, this.opts.signupGrantMicro ?? 1_000 * MICRO_PER_USDC, { now: this.now() });
      this.dirty = true;
      this.log('info', 'account created', { accountId: address });
    }
    return address;
  }

  // ── RPC ────────────────────────────────────────────────────────────────────────────────

  async rpc(s: Session, id: number, method: RpcMethod, rawParams: unknown) {
    const t0 = performance.now();
    let code = 'OK';
    try {
      const params = RPC_PARAMS[method].safeParse(rawParams ?? undefined);
      if (!params.success) throw new EngineError('INVALID_SIZE', formatZodError(params.error));
      const limiterKey = s.accountId ?? s.id;
      if (!this.rpcLimiter.take(limiterKey, this.now())) throw new EngineError('RATE_LIMITED', 'Too many requests. Slow down for a moment.');
      if (DEMO_CONTROLS.has(method) && this.mode === 'server' && !this.opts.demoControls) throw new EngineError('FORBIDDEN', 'Demo controls are disabled on this server.');
      if (NEEDS_ACCOUNT.has(method) && !s.accountId) throw new EngineError('UNAUTHENTICATED', 'Sign in with your wallet to trade.');
      const result = await this.dispatch(s, method, (params.data ?? {}) as Record<string, unknown>);
      if (MUTATING.has(method)) {
        this.dirty = true;
        await this.opts.afterMutation?.();
      }
      s.out({ t: 'res', id, ok: true, result });
    } catch (e) {
      const error: RpcError = isEngineError(e)
        ? { code: e.code, message: e.message }
        : { code: 'INTERNAL', message: 'Something went wrong on the exchange. Your balances are unchanged.' };
      code = error.code;
      if (!isEngineError(e) || e.code === 'INTERNAL') this.log('error', 'rpc failed', { method, session: s.id, err: e instanceof Error ? e.message : String(e) });
      s.out({ t: 'res', id, ok: false, error });
    } finally {
      this.metrics.rpcTotal.inc({ method, code });
      this.metrics.rpcMs.observe(performance.now() - t0, { method });
      this.collect();
    }
  }

  private async dispatch(s: Session, method: RpcMethod, p: Record<string, unknown>): Promise<unknown> {
    const now = this.now();
    const acct = s.accountId ?? '';
    switch (method) {
      case 'listMarkets':
        return this.listMarkets(s.accountId);
      case 'getMarket': {
        const k = String(p.idOrSlug);
        const m = this.ex.state.markets[k] ?? Object.values(this.ex.state.markets).find((x) => x.slug === k);
        if (!m) throw new EngineError('MARKET_NOT_FOUND', 'Market not found.');
        const rates = FEE_SCHEDULE[FEE_CATEGORY_FOR[m.category]];
        return { summary: this.summary(m), fees: { takerBps: rates.takerBps, makerBps: rates.makerBps } } satisfies RpcMethods['getMarket']['result'];
      }
      case 'getHistory':
        return this.history(String(p.marketId), p.range as CandleRange, now);
      case 'placeOrder': {
        if (!this.orderLimiter.take(acct, now)) throw new EngineError('RATE_LIMITED', 'Too many orders. Slow down for a moment.');
        const t0 = performance.now();
        try {
          const r = this.ex.placeOrder(acct, p as unknown as RpcMethods['placeOrder']['params'], now);
          this.metrics.ordersTotal.inc({ result: r.duplicate ? 'duplicate' : 'accepted' });
          return r;
        } catch (e) {
          this.metrics.ordersTotal.inc({ result: isEngineError(e) ? e.code : 'INTERNAL' });
          throw e;
        } finally {
          this.metrics.matchMs.observe(performance.now() - t0);
        }
      }
      case 'cancelOrder':
        return this.ex.cancelOrder(acct, String(p.orderId), now);
      case 'replaceOrder': {
        if (!this.orderLimiter.take(acct, now)) throw new EngineError('RATE_LIMITED', 'Too many orders. Slow down for a moment.');
        const change = { clientOrderId: String(p.clientOrderId), ...(p.price !== undefined ? { price: Number(p.price) } : {}), ...(p.shares !== undefined ? { shares: Number(p.shares) } : {}) };
        return this.ex.replaceOrder(acct, String(p.orderId), change, now);
      }
      case 'cancelAll': {
        let cancelled = 0;
        for (const o of this.ex.openOrders(acct)) {
          if (p.marketId && o.marketId !== p.marketId) continue;
          try {
            this.ex.cancelOrder(acct, o.id, now);
            cancelled++;
          } catch (e) {
            if (!isEngineError(e)) throw e;
          }
        }
        return { cancelled };
      }
      case 'getPortfolio':
        return this.portfolio(acct);
      case 'deposit': {
        const amount = Number(p.amountMicro);
        if (amount < 5 * MICRO_PER_USDC || amount > 10_000 * MICRO_PER_USDC) throw new EngineError('INVALID_SIZE', 'Demo deposits must be between $5 and $10,000.');
        if (this.mode === 'server') this.checkFaucet(acct, amount, now);
        return this.ex.deposit(acct, amount, now);
      }
      case 'leaderboard':
        return this.leaderboard(p.by === 'volume' ? 'volume' : 'pnl', s.accountId);
      case 'authNonce':
        if (!this.authLimiter.take(`nonce:${String(p.address)}`, now)) throw new EngineError('RATE_LIMITED', 'Too many sign-in attempts. Wait a minute.');
        if (this.mode === 'server' && this.opts.allowedOrigins?.length && !this.opts.allowedOrigins.includes(String(p.origin))) {
          throw new EngineError('AUTH_MESSAGE_INVALID', 'Sign-in is not allowed from this origin.');
        }
        return issueChallenge(this.auth, String(p.address), String(p.origin), now);
      case 'authVerify': {
        const session = verifySignIn(this.auth, String(p.address), String(p.message), new Uint8Array(p.signature as number[]), now);
        // Bind this connection to the signed-in identity (demo mode keeps the local account).
        const accountId = this.accountForAddress(session.address);
        this.bindAccount(s, accountId);
        this.opts.onSessionCreated?.({ tokenHash: hashToken(session.token), address: session.address, accountId, issuedAt: session.issuedAt, expiresAt: session.expiresAt });
        return session;
      }
      case 'authSession': {
        try {
          return requireSession(this.auth, String(p.token), now);
        } catch {
          return null;
        }
      }
      case 'authLogout':
        revokeSession(this.auth, String(p.token));
        this.opts.onSessionRevoked?.(hashToken(String(p.token)));
        if (this.mode === 'server') this.bindAccount(s, null);
        return { ok: true };
      case 'receiptPayload': {
        const trade = this.accountTrade(acct, String(p.tradeId));
        const hash = await tradeHash(trade);
        return { memo: receiptMemo(trade.id, hash), tradeHash: hash };
      }
      case 'registerReceipt':
        return this.registerReceipt(acct, String(p.token), String(p.tradeId), String(p.signature), now);
      case 'listReceipts':
        return Object.values(this.receipts)
          .filter((r) => this.mode === 'demo' || (s.accountId !== null && r.accountId === s.accountId))
          .sort((a, b) => b.createdAt - a.createdAt);
      case 'setIntensity': {
        const v = p.intensity as RpcMethods['setIntensity']['params']['intensity'];
        this.simulator.intensity = v;
        return { intensity: v };
      }
      case 'forceResolve':
        this.simulator.forceResolve(String(p.marketId), p.outcome as 'YES' | 'NO' | 'VOID', now);
        return { ok: true };
      case 'resetDemo':
        return { ok: true }; // the worker host wipes storage and restarts
      case 'stats':
        return this.stats();
    }
  }

  private checkFaucet(accountId: string, amount: number, now: number) {
    const f = this.faucet[accountId];
    const w = f && now - f.windowStart < FAUCET_WINDOW_MS ? f : { windowStart: now, totalMicro: 0 };
    if (w.totalMicro + amount > FAUCET_LIMIT_MICRO) throw new EngineError('RATE_LIMITED', 'Demo deposit limit reached ($2,000 per 24 hours).');
    this.faucet[accountId] = { windowStart: w.windowStart, totalMicro: w.totalMicro + amount };
  }

  // ── Read models ────────────────────────────────────────────────────────────────────────

  ticker(m: Market): TickerEntry {
    const stats = this.ex.state.stats[m.id];
    const price = m.status === 'RESOLVED' ? (m.outcome === 'YES' ? 100 : 0) : this.ex.displayPrice(m.id);
    const history = this.ex.state.history[m.id] ?? [];
    const dayAgo = this.now() - 86_400_000;
    const ref = history.find((pt) => pt.t >= dayAgo) ?? history[0];
    const bid = this.ex.bestBid(m.id);
    const ask = this.ex.bestAsk(m.id);
    return {
      marketId: m.id,
      price,
      ...(bid !== undefined ? { bid } : {}),
      ...(ask !== undefined ? { ask } : {}),
      change: ref ? price - ref.yes : 0,
      volumeMicro: stats?.volumeMicro ?? 0,
      status: m.status,
      depthMicro: this.depthNearTouch(m.id),
      ...(m.live ? { live: { homeScore: m.live.homeScore, awayScore: m.live.awayScore, minute: m.live.minute } } : {}),
      v: this.tickerVersion,
    };
  }

  /** Liquidity: USDC resting within 5¢ of the best bid and ask (both sides). */
  private depthNearTouch(marketId: string): number {
    const snap = this.ex.bookSnapshot(marketId, 99);
    const bb = snap.bids[0]?.price;
    const ba = snap.asks[0]?.price;
    let usd = 0;
    for (const l of snap.bids) if (bb !== undefined && bb - l.price <= 5) usd += l.shares * l.price * MICRO_PER_CENT;
    for (const l of snap.asks) if (ba !== undefined && l.price - ba <= 5) usd += l.shares * (100 - l.price) * MICRO_PER_CENT;
    return usd;
  }

  summary(m: Market): MarketSummary {
    return {
      market: m,
      ticker: this.ticker(m),
      tradeCount: this.ex.state.stats[m.id]?.tradeCount ?? 0,
      openInterestShares: (this.ex.state.collateralMicro[m.id] ?? 0) / MICRO_PER_USDC,
    };
  }

  private listMarkets(accountId: string | null): MarketSummary[] {
    return Object.values(this.ex.state.markets)
      .filter((m) => this.ex.state.books[m.id] || m.status === 'OPEN' || (accountId !== null && this.hasPosition(accountId, m.id)))
      .map((m) => this.summary(m));
  }

  private hasPosition(accountId: string, marketId: string) {
    return Boolean(this.ex.getPosition(accountId, marketId, 'YES') ?? this.ex.getPosition(accountId, marketId, 'NO'));
  }

  private history(marketId: string, range: CandleRange, now: number): RpcMethods['getHistory']['result'] {
    const all = this.ex.state.history[marketId] ?? [];
    const from = now - RANGE_MS[range];
    const points = all.filter((pt) => pt.t >= from);
    return { points: downsample(points, 600), candles: toCandles(points, BUCKET_MS[range], this.ex.state.trades[marketId] ?? []) };
  }

  positionView(p: Position): PositionView {
    const m = this.ex.state.markets[p.marketId];
    const held = p.shares + p.lockedShares;
    const yes = m ? (m.status === 'RESOLVED' ? (m.outcome === 'YES' ? 100 : 0) : this.ex.displayPrice(m.id)) : 50;
    const mark = p.outcome === 'YES' ? yes : 100 - yes;
    const value = held * mark * MICRO_PER_CENT;
    const settledOrEmpty = Boolean(p.settled) || held === 0;
    return {
      ...p,
      question: m?.question ?? 'Archived market',
      slug: m?.slug ?? '',
      marketStatus: m?.status ?? 'RESOLVED',
      marketKind: m?.kind ?? 'EVENT',
      outcomeLabel: m ? (p.outcome === 'YES' ? m.yesLabel : m.noLabel) : p.outcome,
      heldShares: held,
      markPrice: mark,
      valueMicro: settledOrEmpty ? 0 : value,
      avgPriceCents: held > 0 ? p.costMicro / held / MICRO_PER_CENT : 0,
      unrealizedPnlMicro: settledOrEmpty ? 0 : value - p.costMicro,
      bucket: settledOrEmpty ? 'CLOSED' : 'ACTIVE',
    };
  }

  portfolio(accountId: string): PortfolioSnapshot {
    const account = this.ex.getAccount(accountId);
    const positions = Object.values(this.ex.state.positions)
      .filter((p) => p.accountId === accountId && (p.boughtShares > 0 || p.shares + p.lockedShares > 0))
      .map((p) => this.positionView(p))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const orders = Object.values(this.ex.state.orders).filter((o) => o.accountId === accountId);
    const openOrders = orders.filter((o) => o.status === 'OPEN' || o.status === 'PARTIAL').sort((a, b) => b.createdAt - a.createdAt);
    const orderHistory = orders.filter((o) => o.status !== 'OPEN' && o.status !== 'PARTIAL').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
    const activity = this.ex.state.activity.filter((a) => a.accountId === accountId).slice(-300).reverse();
    let positionsValue = 0;
    let unrealized = 0;
    let realized = 0;
    for (const p of positions) {
      positionsValue += p.valueMicro;
      unrealized += p.unrealizedPnlMicro;
      realized += p.realizedPnlMicro;
    }
    return {
      account: { ...account },
      positions,
      openOrders,
      orderHistory,
      activity,
      totals: {
        positionsValueMicro: positionsValue,
        unrealizedPnlMicro: unrealized,
        realizedPnlMicro: realized,
        allTimePnlMicro: realized + unrealized,
        totalValueMicro: account.cashMicro + account.lockedMicro + positionsValue,
      },
    };
  }

  private leaderboard(by: 'pnl' | 'volume', me: string | null): LeaderboardRow[] {
    const pnl: Record<string, number> = {};
    for (const p of Object.values(this.ex.state.positions)) {
      const v = this.positionView(p);
      pnl[p.accountId] = (pnl[p.accountId] ?? 0) + v.realizedPnlMicro + v.unrealizedPnlMicro;
    }
    const rows = Object.values(this.ex.state.accounts)
      .filter((a) => a.id !== TREASURY_ID && !a.id.startsWith('mm-'))
      .map((a) => ({ accountId: a.id, name: a.name, isBot: a.isBot, isYou: a.id === me, pnlMicro: pnl[a.id] ?? 0, volumeMicro: a.volumeMicro }));
    rows.sort((a, b) => (by === 'pnl' ? b.pnlMicro - a.pnlMicro : b.volumeMicro - a.volumeMicro));
    return rows.slice(0, 100).map((r, i) => ({ ...r, rank: i + 1 }));
  }

  private accountTrade(accountId: string, tradeId: string): Trade {
    for (const tape of Object.values(this.ex.state.trades)) {
      const t = tape.find((x) => x.id === tradeId);
      if (t) {
        if (t.makerAccountId !== accountId && t.takerAccountId !== accountId) throw new EngineError('FORBIDDEN', 'You can only record receipts for your own trades.');
        return t;
      }
    }
    throw new EngineError('RECEIPT_INVALID', 'Trade not found (only recent trades can be recorded).');
  }

  private async registerReceipt(accountId: string, token: string, tradeId: string, signature: string, now: number): Promise<Receipt> {
    const session = requireSession(this.auth, token, now);
    if (this.mode === 'server' && session.address !== accountId) throw new EngineError('FORBIDDEN', 'Session does not match this account.');
    assertSignatureFormat(signature);
    const existing = this.receipts[tradeId];
    if (existing && existing.status !== 'FAILED') throw new EngineError('RECEIPT_DUPLICATE', 'A receipt is already recorded for this trade.');
    if (Object.values(this.receipts).some((r) => r.signature === signature && r.tradeId !== tradeId)) {
      throw new EngineError('RECEIPT_DUPLICATE', 'This transaction is already registered for another trade.');
    }
    const trade = this.accountTrade(accountId, tradeId);
    const hash = await tradeHash(trade);
    let receipt: Receipt = { tradeId, marketId: trade.marketId, signature, address: session.address, memo: receiptMemo(tradeId, hash), tradeHash: hash, status: 'PENDING', createdAt: now };
    if (this.opts.fetchImpl) {
      for (let i = 0; i < 6; i++) {
        try {
          receipt = await verifyReceiptOnChain(receipt, this.opts.fetchImpl);
        } catch {
          receipt = { ...receipt, status: 'PENDING', error: 'Devnet RPC unreachable.' };
        }
        if (receipt.status !== 'PENDING') break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
    this.receipts[tradeId] = { ...receipt, accountId };
    this.opts.onReceipt?.({ ...receipt, accountId });
    if (receipt.status === 'VERIFIED') {
      this.ex.addActivity(accountId, 'RECEIPT_RECORDED', `Devnet receipt verified for trade ${tradeId}`, this.now(), { marketId: trade.marketId, tradeId });
    }
    return receipt;
  }

  private stats(): ServerStats {
    const elapsed = Math.max(1, (Date.now() - this.statsSince) / 1000);
    const minuteAgo = this.now() - 60_000;
    this.tradeTimes = this.tradeTimes.filter((t) => t >= minuteAgo);
    const tick = this.metrics.tickMs.stats();
    const s: ServerStats = {
      tickMsAvg: tick.mean,
      eventsPerSec: this.metrics.engineEvents.get() / elapsed,
      messagesPerSec: [...this.metrics.messagesOut.values.values()].reduce((a, b) => a + b, 0) / elapsed,
      openOrders: Object.values(this.ex.state.orders).filter((o) => o.status === 'OPEN' || o.status === 'PARTIAL').length,
      markets: Object.values(this.ex.state.markets).filter((m) => m.status === 'OPEN').length,
      tradesPerMin: this.tradeTimes.length,
      intensity: this.simulator.intensity,
      stateBytes: 0,
      lastPersistMs: this.lastPersistMs,
    };
    return s;
  }

  lastPersistMs = 0;

  invariants() {
    return checkInvariants(this.ex.state);
  }

  snapshot(): PersistedState {
    return { schema: PERSIST_SCHEMA, exchange: this.ex.state, sim: this.sim, auth: this.auth, receipts: this.receipts, faucet: this.faucet, savedAt: this.now() };
  }

  // ── Clock ──────────────────────────────────────────────────────────────────────────────

  tick(dtMs: number) {
    const t0 = performance.now();
    this.simulator.tick(this.now(), dtMs);
    this.collect();
    this.dirty = true;
    this.metrics.tickMs.observe(performance.now() - t0);
  }

  markFeedDirty() {
    this.feedDirty = true;
  }

  // ── Subscriptions & fan-out ────────────────────────────────────────────────────────────

  subscribe(s: Session, channel: Channel) {
    s.subs.add(channel);
    s.seq.set(channel, 0);
    const kind = channelKind(channel);
    let data: unknown;
    if (kind === 'ticker') {
      const snap: Record<string, TickerEntry> = {};
      for (const m of Object.values(this.ex.state.markets)) {
        const t = this.ticker(m);
        snap[m.id] = t;
        if (!this.sentTicker.has(m.id)) this.sentTicker.set(m.id, tickerKey(t));
      }
      data = snap;
    } else if (kind === 'account') {
      data = s.accountId && this.ex.state.accounts[s.accountId] ? this.portfolio(s.accountId) : null;
    } else if (kind === 'feed') {
      data = { mode: this.opts.feed.mode, prices: { ...this.opts.feed.prices } } satisfies FeedStatus;
    } else if (kind === 'book') {
      const marketId = channel.slice(5);
      if (!this.sentBooks.has(marketId)) this.sentBooks.set(marketId, this.fullLevels(marketId));
      data = this.ex.bookSnapshot(marketId, 99);
    } else {
      const marketId = channel.slice(7);
      data = (this.ex.state.trades[marketId] ?? []).slice(-60).reverse().map((t) => publicTrade(t, s.accountId ?? ''));
    }
    s.out({ t: 'snap', channel, seq: s.nextSeq(channel), data });
  }

  unsubscribe(s: Session, channel: Channel) {
    s.subs.delete(channel);
    this.dropChannelIfUnused(channel);
  }

  private dropChannelIfUnused(channel: Channel) {
    if (!channel.startsWith('book:')) return;
    for (const s of this.sessions) if (s.subs.has(channel)) return;
    this.sentBooks.delete(channel.slice(5));
  }

  private fullLevels(marketId: string): Map<string, BookLevelChange> {
    const snap = this.ex.bookSnapshot(marketId, 99);
    const map = new Map<string, BookLevelChange>();
    for (const l of snap.bids) map.set(`B${l.price}`, { side: 'BID', price: l.price, shares: l.shares, orders: l.orders });
    for (const l of snap.asks) map.set(`A${l.price}`, { side: 'ASK', price: l.price, shares: l.shares, orders: l.orders });
    return map;
  }

  private accountDelta(accountId: string): AccountDelta {
    let d = this.pendingAccounts.get(accountId);
    if (!d) this.pendingAccounts.set(accountId, (d = {}));
    return d;
  }

  /** Turn engine events into dirty flags. Cheap; real work happens in flush(). */
  private collect() {
    const events = this.ex.drainEvents();
    if (events.length) this.metrics.engineEvents.inc({}, events.length);
    for (const e of events) {
      switch (e.type) {
        case 'book':
          this.dirtyBooks.add(e.marketId);
          this.dirtyMarkets.add(e.marketId);
          break;
        case 'trade': {
          this.metrics.tradesTotal.inc();
          // State maker fills explicitly so clients can notify without inferring from diffs.
          if (this.isHuman(e.trade.makerAccountId)) {
            const o = this.ex.state.orders[e.trade.makerOrderId];
            if (o) {
              (this.accountDelta(o.accountId).makerFills ??= []).push({
                tradeId: e.trade.id,
                orderId: o.id,
                marketId: o.marketId,
                outcome: o.outcome,
                side: o.side,
                price: o.outcome === 'YES' ? e.trade.yesPrice : 100 - e.trade.yesPrice,
                shares: e.trade.shares,
                filledShares: o.filledShares,
                orderShares: o.shares,
              });
            }
          }
          this.tradeTimes.push(e.trade.ts);
          this.dirtyMarkets.add(e.trade.marketId);
          const list = this.pendingTrades.get(e.trade.marketId) ?? [];
          list.push(e.trade);
          this.pendingTrades.set(e.trade.marketId, list);
          break;
        }
        case 'market':
          this.dirtyMarkets.add(e.marketId);
          break;
        case 'order':
          if (this.isHuman(e.order.accountId)) upsert((this.accountDelta(e.order.accountId).orders ??= []), e.order);
          break;
        case 'position':
          if (this.isHuman(e.position.accountId)) {
            const v = this.positionView(e.position);
            const list = (this.accountDelta(e.position.accountId).positions ??= []);
            const i = list.findIndex((x) => x.marketId === v.marketId && x.outcome === v.outcome);
            if (i >= 0) list[i] = v;
            else list.push(v);
          }
          break;
        case 'account':
          if (this.isHuman(e.accountId)) this.accountDelta(e.accountId);
          break;
        case 'activity':
          if (this.isHuman(e.activity.accountId)) (this.accountDelta(e.activity.accountId).activity ??= []).push(e.activity);
          break;
      }
    }
  }

  private isHuman(accountId: string) {
    const a = this.ex.state.accounts[accountId];
    return Boolean(a && !a.isBot);
  }

  /** Emit at most one delta per subscribed channel per session. Called every 100 ms. */
  flush() {
    const t0 = performance.now();
    this.collect();
    const sessions = [...this.sessions];

    // Ticker: computed once.
    let tickerDelta: Record<string, TickerEntry> | undefined;
    if (this.dirtyMarkets.size && sessions.some((s) => s.subs.has('ticker'))) {
      this.tickerVersion++;
      const delta: Record<string, TickerEntry> = {};
      for (const id of this.dirtyMarkets) {
        const m = this.ex.state.markets[id];
        if (!m) continue;
        const t = this.ticker(m);
        const k = tickerKey(t);
        if (this.sentTicker.get(id) === k) continue;
        this.sentTicker.set(id, k);
        delta[id] = t;
      }
      if (Object.keys(delta).length) tickerDelta = delta;
    }

    // Book level diffs: computed once per market with subscribers.
    const bookDeltas = new Map<string, BookLevelChange[]>();
    for (const marketId of this.dirtyBooks) {
      const prev = this.sentBooks.get(marketId);
      if (!prev) continue; // nobody subscribed
      const next = this.fullLevels(marketId);
      const changes: BookLevelChange[] = [];
      for (const [k, lvl] of next) {
        const old = prev.get(k);
        if (!old || old.shares !== lvl.shares || old.orders !== lvl.orders) changes.push(lvl);
      }
      for (const [k, old] of prev) if (!next.has(k)) changes.push({ ...old, shares: 0, orders: 0 });
      this.sentBooks.set(marketId, next);
      if (changes.length) bookDeltas.set(marketId, changes);
    }

    // Accounts with live positions in markets whose prices moved get fresh marks.
    if (this.dirtyMarkets.size) {
      for (const p of Object.values(this.ex.state.positions)) {
        if (p.settled || p.shares + p.lockedShares === 0 || !this.dirtyMarkets.has(p.marketId) || !this.isHuman(p.accountId)) continue;
        if (!sessions.some((s) => s.accountId === p.accountId && s.subs.has('account'))) continue;
        const list = (this.accountDelta(p.accountId).positions ??= []);
        if (!list.some((x) => x.marketId === p.marketId && x.outcome === p.outcome)) list.push(this.positionView(p));
      }
    }

    const feed = this.feedDirty ? ({ mode: this.opts.feed.mode, prices: { ...this.opts.feed.prices } } satisfies FeedStatus) : undefined;

    for (const s of sessions) {
      if (tickerDelta && s.subs.has('ticker')) s.out({ t: 'delta', channel: 'ticker', seq: s.nextSeq('ticker'), data: tickerDelta });
      for (const [marketId, changes] of bookDeltas) {
        const c: Channel = `book:${marketId}`;
        if (s.subs.has(c)) s.out({ t: 'delta', channel: c, seq: s.nextSeq(c), data: changes });
      }
      for (const [marketId, trades] of this.pendingTrades) {
        const c: Channel = `trades:${marketId}`;
        if (s.subs.has(c) && trades.length) s.out({ t: 'delta', channel: c, seq: s.nextSeq(c), data: trades.map((t) => publicTrade(t, s.accountId ?? '')).reverse() });
      }
      if (s.accountId && s.subs.has('account')) {
        const d = this.pendingAccounts.get(s.accountId);
        if (d) {
          const acc = this.ex.state.accounts[s.accountId];
          s.out({ t: 'delta', channel: 'account', seq: s.nextSeq('account'), data: { ...d, ...(acc ? { account: { ...acc } } : {}) } satisfies AccountDelta });
        }
      }
      if (feed && s.subs.has('feed')) s.out({ t: 'delta', channel: 'feed', seq: s.nextSeq('feed'), data: feed });
    }

    this.dirtyBooks.clear();
    this.dirtyMarkets.clear();
    this.pendingTrades.clear();
    this.pendingAccounts.clear();
    this.feedDirty = false;
    this.metrics.flushMs.observe(performance.now() - t0);
  }
}

function tickerKey(t: TickerEntry) {
  return `${t.price}|${t.bid ?? ''}|${t.ask ?? ''}|${t.change}|${t.volumeMicro}|${t.status}|${t.depthMicro ?? ''}|${t.live ? `${t.live.homeScore}-${t.live.awayScore}-${t.live.minute}` : ''}`;
}

function upsert(list: Order[], o: Order) {
  const i = list.findIndex((x) => x.id === o.id);
  if (i >= 0) list[i] = o;
  else list.push(o);
}

/** Keep chart payloads small: at most `max` points, always keeping the latest. */
export function downsample(points: PricePoint[], max: number): PricePoint[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out: PricePoint[] = [];
  for (let i = 0; i < max - 1; i++) out.push(points[Math.floor(i * step)]!);
  out.push(points.at(-1)!);
  return out;
}

export function toCandles(points: PricePoint[], bucketMs: number, trades: { ts: number; shares: number }[]): Candle[] {
  const candles: Candle[] = [];
  let cur: Candle | undefined;
  for (const pt of points) {
    const time = Math.floor(Math.floor(pt.t / bucketMs) * bucketMs / 1000);
    if (!cur || cur.time !== time) {
      if (cur) candles.push(cur);
      cur = { time, open: cur?.close ?? pt.yes, high: pt.yes, low: pt.yes, close: pt.yes, volume: 0 };
      cur.high = Math.max(cur.high, cur.open);
      cur.low = Math.min(cur.low, cur.open);
    } else {
      cur.high = Math.max(cur.high, pt.yes);
      cur.low = Math.min(cur.low, pt.yes);
      cur.close = pt.yes;
    }
  }
  if (cur) candles.push(cur);
  const byTime = new Map(candles.map((c) => [c.time, c]));
  for (const t of trades) {
    const c = byTime.get(Math.floor(Math.floor(t.ts / bucketMs) * bucketMs / 1000));
    if (c) c.volume += t.shares;
  }
  return candles;
}
