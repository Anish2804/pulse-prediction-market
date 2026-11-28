/**
 * ExchangeServer: the "backend" of PULSE.
 *
 * Owns the Exchange (matching engine + ledger) and the Simulator, answers RPCs, and fans out
 * channel updates. It runs inside a Web Worker so the UI thread only ever does rendering work,
 * but it has no Worker globals itself, so it is unit-testable in Node.
 *
 * Batching: engine events mark channels dirty; flush() (every 100ms) turns dirty state into at
 * most one delta per channel. A burst of 500 order-book changes becomes one message.
 */

import { Exchange, TREASURY_ID, checkInvariants, createEmptyState, type ExchangeState } from '@/engine/exchange';
import { EngineError, isEngineError } from '@/engine/errors';
import { FEE_SCHEDULE } from '@/engine/fees';
import { MICRO_PER_CENT, MICRO_PER_USDC } from '@/engine/money';
import { FEE_CATEGORY_FOR, type Candle, type Market, type Order, type Position, type PricePoint } from '@/engine/types';
import { Simulator, USER_ID, createSimState, type PriceSource, type SimState } from '@/sim/simulator';
import { RateLimiter, createAuthState, issueChallenge, requireSession, verifySignIn, type AuthState } from './auth';
import { assertSignatureFormat, receiptMemo, tradeHash, verifyReceiptOnChain, type FetchLike } from './receipts';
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
  type PublicTrade,
  type Receipt,
  type RpcMethod,
  type RpcMethods,
  type ServerMessage,
  type ServerStats,
  type TickerEntry,
} from './protocol';

export interface PersistedState {
  schema: 3;
  exchange: ExchangeState;
  sim: SimState;
  auth: AuthState;
  receipts: Record<string, Receipt>;
  savedAt: number;
}

export interface ServerDeps {
  send: (msg: ServerMessage) => void;
  feed: PriceSource & { mode: FeedStatus['mode']; prices: FeedStatus['prices'] };
  now?: () => number;
  fetchImpl?: FetchLike;
  restored?: PersistedState | undefined;
  seed?: number;
}

const RANGE_MS: Record<CandleRange, number> = { '1H': 3_600_000, '6H': 21_600_000, '1D': 86_400_000, '1W': 604_800_000, ALL: Number.POSITIVE_INFINITY };
const BUCKET_MS: Record<CandleRange, number> = { '1H': 60_000, '6H': 300_000, '1D': 900_000, '1W': 3_600_000, ALL: 3_600_000 };

export class ExchangeServer {
  ex: Exchange;
  sim: SimState;
  simulator: Simulator;
  auth: AuthState;
  receipts: Record<string, Receipt>;
  dirty = false;

  private readonly send: ServerDeps['send'];
  private readonly feed: ServerDeps['feed'];
  private readonly now: () => number;
  private readonly fetchImpl: FetchLike | undefined;
  private subs = new Set<Channel>();
  private seq = new Map<Channel, number>();
  private sentBooks = new Map<string, Map<string, BookLevelChange>>();
  private sentTicker = new Map<string, string>();
  private tickerVersion = 0;
  private dirtyBooks = new Set<string>();
  private dirtyMarkets = new Set<string>();
  private pendingTrades = new Map<string, PublicTrade[]>();
  private pendingAccount: AccountDelta = {};
  private accountDirty = false;
  private feedDirty = false;
  private limiter = new RateLimiter(12, 6);
  private metrics = { ticks: 0, tickMs: 0, events: 0, messages: 0, since: Date.now(), trades: [] as number[], lastPersistMs: 0, stateBytes: 0 };

  constructor(deps: ServerDeps) {
    this.send = deps.send;
    this.feed = deps.feed;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetchImpl;
    const now = this.now();
    const restored = deps.restored?.schema === 3 ? deps.restored : undefined;
    this.ex = new Exchange(restored?.exchange ?? createEmptyState());
    this.sim = restored?.sim ?? createSimState(now);
    this.auth = restored?.auth ?? createAuthState();
    this.receipts = restored?.receipts ?? {};
    this.simulator = new Simulator(this.ex, this.sim, this.feed, deps.seed ?? (now % 100_000));
    this.simulator.bootstrap(now);
    if (restored) this.simulator.catchUp(now);
    this.ex.drainEvents();
    this.send({ t: 'ready', serverTime: now, restored: Boolean(restored) });
  }

  // ── Persistence ────────────────────────────────────────────────────────────────────────

  snapshot(): PersistedState {
    return { schema: 3, exchange: this.ex.state, sim: this.sim, auth: this.auth, receipts: this.receipts, savedAt: this.now() };
  }

  notePersist(ms: number, bytes: number) {
    this.metrics.lastPersistMs = ms;
    this.metrics.stateBytes = bytes;
  }

  // ── Message handling ───────────────────────────────────────────────────────────────────

  handle(msg: ClientMessage) {
    if (msg.t === 'sub') return this.subscribe(msg.channel);
    if (msg.t === 'unsub') {
      this.subs.delete(msg.channel);
      if (msg.channel.startsWith('book:')) this.sentBooks.delete(msg.channel.slice(5));
      return;
    }
    if (msg.t === 'rpc') void this.rpc(msg.id, msg.method, msg.params);
  }

  private async rpc(id: number, method: RpcMethod, params: unknown) {
    try {
      const result = await this.dispatch(method, params);
      this.send({ t: 'res', id, ok: true, result });
    } catch (e) {
      const error = isEngineError(e) ? { code: e.code, message: e.message } : { code: 'INTERNAL' as const, message: 'Something went wrong on the exchange. Your balances are unchanged.' };
      if (!isEngineError(e)) console.error('[pulse-server]', e);
      this.send({ t: 'res', id, ok: false, error });
    } finally {
      this.collect();
    }
  }

  private async dispatch(method: RpcMethod, raw: unknown): Promise<unknown> {
    const now = this.now();
    const p = (raw ?? {}) as Record<string, unknown>;
    switch (method) {
      case 'listMarkets':
        return this.listMarkets();
      case 'getMarket': {
        const key = String(p.idOrSlug ?? '');
        const m = this.ex.state.markets[key] ?? Object.values(this.ex.state.markets).find((x) => x.slug === key);
        if (!m) throw new EngineError('MARKET_NOT_FOUND', 'Market not found.');
        const rates = FEE_SCHEDULE[FEE_CATEGORY_FOR[m.category]];
        return { summary: this.summary(m), fees: { takerBps: rates.takerBps, makerBps: rates.makerBps } } satisfies RpcMethods['getMarket']['result'];
      }
      case 'getHistory':
        return this.history(String(p.marketId), (p.range as CandleRange) ?? '1D', now);
      case 'placeOrder': {
        if (!this.limiter.take(USER_ID, now)) throw new EngineError('RATE_LIMITED', 'Too many orders. Slow down for a moment.');
        const input = p as unknown as RpcMethods['placeOrder']['params'];
        if (typeof input.clientOrderId !== 'string' || input.clientOrderId.length < 8 || input.clientOrderId.length > 64) {
          throw new EngineError('INVALID_SIZE', 'Missing idempotency key.');
        }
        this.dirty = true;
        return this.ex.placeOrder(USER_ID, input, now);
      }
      case 'cancelOrder':
        this.dirty = true;
        return this.ex.cancelOrder(USER_ID, String(p.orderId), now);
      case 'cancelAll': {
        let cancelled = 0;
        for (const o of this.ex.openOrders(USER_ID)) {
          if (p.marketId && o.marketId !== p.marketId) continue;
          try {
            this.ex.cancelOrder(USER_ID, o.id, now);
            cancelled++;
          } catch (e) {
            if (!isEngineError(e)) throw e;
          }
        }
        this.dirty = true;
        return { cancelled };
      }
      case 'getPortfolio':
        return this.portfolio();
      case 'deposit': {
        const amount = Number(p.amountMicro);
        if (!Number.isSafeInteger(amount) || amount < 5 * MICRO_PER_USDC || amount > 10_000 * MICRO_PER_USDC) {
          throw new EngineError('INVALID_SIZE', 'Demo deposits must be between $5 and $10,000.');
        }
        this.dirty = true;
        return this.ex.deposit(USER_ID, amount, now);
      }
      case 'leaderboard':
        return this.leaderboard(p.by === 'volume' ? 'volume' : 'pnl');
      case 'authNonce':
        return issueChallenge(this.auth, String(p.address), String(p.origin), now);
      case 'authVerify': {
        const sig = Array.isArray(p.signature) ? new Uint8Array(p.signature as number[]) : new Uint8Array();
        const session = verifySignIn(this.auth, String(p.address), String(p.message), sig, now);
        this.dirty = true;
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
        delete this.auth.sessions[String(p.token)];
        this.dirty = true;
        return { ok: true };
      case 'receiptPayload': {
        const trade = this.userTrade(String(p.tradeId));
        const hash = await tradeHash(trade);
        return { memo: receiptMemo(trade.id, hash), tradeHash: hash };
      }
      case 'registerReceipt':
        return this.registerReceipt(String(p.token), String(p.tradeId), String(p.signature), now);
      case 'listReceipts':
        return Object.values(this.receipts).sort((a, b) => b.createdAt - a.createdAt);
      case 'setIntensity': {
        const v = p.intensity;
        if (v !== 'calm' && v !== 'normal' && v !== 'busy' && v !== 'stress') throw new EngineError('INVALID_SIZE', 'Unknown intensity.');
        this.simulator.intensity = v;
        return { intensity: v };
      }
      case 'forceResolve': {
        const outcome = p.outcome;
        if (outcome !== 'YES' && outcome !== 'NO' && outcome !== 'VOID') throw new EngineError('INVALID_SIZE', 'Unknown outcome.');
        this.simulator.forceResolve(String(p.marketId), outcome, now);
        this.dirty = true;
        return { ok: true };
      }
      case 'resetDemo':
        return { ok: true }; // handled by the worker wrapper (it wipes storage and restarts)
      case 'stats':
        return this.stats();
      default: {
        const never: never = method;
        throw new EngineError('INTERNAL', `Unknown method ${String(never)}`);
      }
    }
  }

  // ── Read models ────────────────────────────────────────────────────────────────────────

  private ticker(m: Market): TickerEntry {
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
      ...(m.live ? { live: { homeScore: m.live.homeScore, awayScore: m.live.awayScore, minute: m.live.minute } } : {}),
      v: this.tickerVersion,
    };
  }

  private summary(m: Market): MarketSummary {
    return {
      market: m,
      ticker: this.ticker(m),
      tradeCount: this.ex.state.stats[m.id]?.tradeCount ?? 0,
      openInterestShares: (this.ex.state.collateralMicro[m.id] ?? 0) / MICRO_PER_USDC,
    };
  }

  private listMarkets(): MarketSummary[] {
    return Object.values(this.ex.state.markets)
      .filter((m) => this.ex.state.books[m.id] || m.status === 'OPEN' || this.userHasPosition(m.id))
      .map((m) => this.summary(m));
  }

  private userHasPosition(marketId: string) {
    return Boolean(this.ex.getPosition(USER_ID, marketId, 'YES') ?? this.ex.getPosition(USER_ID, marketId, 'NO'));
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

  portfolio(): PortfolioSnapshot {
    const account = this.ex.getAccount(USER_ID);
    const positions = Object.values(this.ex.state.positions)
      .filter((p) => p.accountId === USER_ID && (p.boughtShares > 0 || p.shares + p.lockedShares > 0))
      .map((p) => this.positionView(p))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const orders = Object.values(this.ex.state.orders).filter((o) => o.accountId === USER_ID);
    const openOrders = orders.filter((o) => o.status === 'OPEN' || o.status === 'PARTIAL').sort((a, b) => b.createdAt - a.createdAt);
    const orderHistory = orders.filter((o) => o.status !== 'OPEN' && o.status !== 'PARTIAL').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
    const activity = this.ex.state.activity.filter((a) => a.accountId === USER_ID).slice(-300).reverse();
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

  private leaderboard(by: 'pnl' | 'volume'): LeaderboardRow[] {
    const pnl: Record<string, number> = {};
    for (const p of Object.values(this.ex.state.positions)) {
      const v = this.positionView(p);
      pnl[p.accountId] = (pnl[p.accountId] ?? 0) + v.realizedPnlMicro + v.unrealizedPnlMicro;
    }
    const rows = Object.values(this.ex.state.accounts)
      .filter((a) => a.id !== TREASURY_ID && !a.id.startsWith('mm-'))
      .map((a) => ({ accountId: a.id, name: a.name, isBot: a.isBot, isYou: a.id === USER_ID, pnlMicro: pnl[a.id] ?? 0, volumeMicro: a.volumeMicro }));
    rows.sort((a, b) => (by === 'pnl' ? b.pnlMicro - a.pnlMicro : b.volumeMicro - a.volumeMicro));
    return rows.map((r, i) => ({ ...r, rank: i + 1 }));
  }

  private userTrade(tradeId: string) {
    for (const tape of Object.values(this.ex.state.trades)) {
      const t = tape.find((x) => x.id === tradeId);
      if (t) {
        if (t.makerAccountId !== USER_ID && t.takerAccountId !== USER_ID) throw new EngineError('FORBIDDEN', 'You can only record receipts for your own trades.');
        return t;
      }
    }
    throw new EngineError('RECEIPT_INVALID', 'Trade not found (only recent trades can be recorded).');
  }

  private async registerReceipt(token: string, tradeId: string, signature: string, now: number): Promise<Receipt> {
    const session = requireSession(this.auth, token, now);
    assertSignatureFormat(signature);
    const existing = this.receipts[tradeId];
    if (existing && existing.status !== 'FAILED') throw new EngineError('RECEIPT_DUPLICATE', 'A receipt is already recorded for this trade.');
    if (Object.values(this.receipts).some((r) => r.signature === signature && r.tradeId !== tradeId)) {
      throw new EngineError('RECEIPT_DUPLICATE', 'This transaction is already registered for another trade.');
    }
    const trade = this.userTrade(tradeId);
    const hash = await tradeHash(trade);
    let receipt: Receipt = {
      tradeId,
      marketId: trade.marketId,
      signature,
      address: session.address,
      memo: receiptMemo(tradeId, hash),
      tradeHash: hash,
      status: 'PENDING',
      createdAt: now,
    };
    if (this.fetchImpl) {
      // Confirmation can take a few seconds; poll a handful of times.
      for (let i = 0; i < 6; i++) {
        try {
          receipt = await verifyReceiptOnChain(receipt, this.fetchImpl);
        } catch {
          receipt = { ...receipt, status: 'PENDING', error: 'Devnet RPC unreachable.' };
        }
        if (receipt.status !== 'PENDING') break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
    this.receipts[tradeId] = receipt;
    if (receipt.status === 'VERIFIED') {
      this.ex.addActivity(USER_ID, 'RECEIPT_RECORDED', `Devnet receipt verified for trade ${tradeId}`, this.now(), { marketId: trade.marketId, tradeId });
    }
    this.dirty = true;
    return receipt;
  }

  private stats(): ServerStats {
    const elapsed = Math.max(1, (Date.now() - this.metrics.since) / 1000);
    const minuteAgo = this.now() - 60_000;
    this.metrics.trades = this.metrics.trades.filter((t) => t >= minuteAgo);
    const s: ServerStats = {
      tickMsAvg: this.metrics.ticks ? this.metrics.tickMs / this.metrics.ticks : 0,
      eventsPerSec: this.metrics.events / elapsed,
      messagesPerSec: this.metrics.messages / elapsed,
      openOrders: Object.values(this.ex.state.orders).filter((o) => o.status === 'OPEN' || o.status === 'PARTIAL').length,
      markets: Object.values(this.ex.state.markets).filter((m) => m.status === 'OPEN').length,
      tradesPerMin: this.metrics.trades.length,
      intensity: this.simulator.intensity,
      stateBytes: this.metrics.stateBytes,
      lastPersistMs: this.metrics.lastPersistMs,
    };
    this.metrics = { ...this.metrics, ticks: 0, tickMs: 0, events: 0, messages: 0, since: Date.now() };
    return s;
  }

  invariants() {
    return checkInvariants(this.ex.state);
  }

  // ── Simulation clock ───────────────────────────────────────────────────────────────────

  tick(dtMs: number) {
    const t0 = performance.now();
    this.simulator.tick(this.now(), dtMs);
    this.collect();
    this.dirty = true;
    this.metrics.ticks++;
    this.metrics.tickMs += performance.now() - t0;
  }

  markFeedDirty() {
    this.feedDirty = true;
  }

  // ── Subscriptions and batched fan-out ─────────────────────────────────────────────────

  private nextSeq(c: Channel) {
    const s = (this.seq.get(c) ?? 0) + 1;
    this.seq.set(c, s);
    return s;
  }

  private out(msg: ServerMessage) {
    this.metrics.messages++;
    this.send(msg);
  }

  private subscribe(channel: Channel) {
    this.subs.add(channel);
    this.seq.set(channel, 0);
    const kind = channelKind(channel);
    let data: unknown;
    if (kind === 'ticker') {
      const snap: Record<string, TickerEntry> = {};
      for (const m of Object.values(this.ex.state.markets)) {
        const t = this.ticker(m);
        snap[m.id] = t;
        this.sentTicker.set(m.id, tickerKey(t));
      }
      data = snap;
    } else if (kind === 'account') {
      data = this.portfolio();
      this.pendingAccount = {};
    } else if (kind === 'feed') {
      data = { mode: this.feed.mode, prices: { ...this.feed.prices } } satisfies FeedStatus;
    } else if (kind === 'book') {
      const marketId = channel.slice(5);
      const levels = this.fullLevels(marketId);
      this.sentBooks.set(marketId, levels);
      data = this.ex.bookSnapshot(marketId, 99);
    } else {
      const marketId = channel.slice(7);
      data = (this.ex.state.trades[marketId] ?? []).slice(-60).reverse().map((t) => publicTrade(t, USER_ID));
      this.pendingTrades.delete(marketId);
    }
    this.out({ t: 'snap', channel, seq: this.nextSeq(channel), data });
  }

  private fullLevels(marketId: string): Map<string, BookLevelChange> {
    const snap = this.ex.bookSnapshot(marketId, 99);
    const map = new Map<string, BookLevelChange>();
    for (const l of snap.bids) map.set(`B${l.price}`, { side: 'BID', price: l.price, shares: l.shares, orders: l.orders });
    for (const l of snap.asks) map.set(`A${l.price}`, { side: 'ASK', price: l.price, shares: l.shares, orders: l.orders });
    return map;
  }

  /** Turn raw engine events into dirty flags. Cheap; real work happens in flush(). */
  private collect() {
    const events = this.ex.drainEvents();
    this.metrics.events += events.length;
    for (const e of events) {
      switch (e.type) {
        case 'book':
          this.dirtyBooks.add(e.marketId);
          this.dirtyMarkets.add(e.marketId);
          break;
        case 'trade': {
          this.metrics.trades.push(e.trade.ts);
          this.dirtyMarkets.add(e.trade.marketId);
          const list = this.pendingTrades.get(e.trade.marketId) ?? [];
          list.push(publicTrade(e.trade, USER_ID));
          this.pendingTrades.set(e.trade.marketId, list);
          break;
        }
        case 'market':
          this.dirtyMarkets.add(e.marketId);
          break;
        case 'order':
          if (e.order.accountId === USER_ID) {
            this.accountDirty = true;
            upsert((this.pendingAccount.orders ??= []), e.order);
          }
          break;
        case 'position':
          if (e.position.accountId === USER_ID) {
            this.accountDirty = true;
            const v = this.positionView(e.position);
            const list = (this.pendingAccount.positions ??= []);
            const i = list.findIndex((x) => x.marketId === v.marketId && x.outcome === v.outcome);
            if (i >= 0) list[i] = v;
            else list.push(v);
          }
          break;
        case 'account':
          if (e.accountId === USER_ID) this.accountDirty = true;
          break;
        case 'activity':
          if (e.activity.accountId === USER_ID) {
            this.accountDirty = true;
            (this.pendingAccount.activity ??= []).push(e.activity);
          }
          break;
      }
    }
  }

  /** Emit at most one delta per subscribed channel. Called on a fixed cadence (100ms). */
  flush() {
    this.collect();

    if (this.subs.has('ticker') && this.dirtyMarkets.size) {
      this.tickerVersion++;
      const delta: Record<string, TickerEntry> = {};
      for (const id of this.dirtyMarkets) {
        const m = this.ex.state.markets[id];
        if (!m) continue;
        const t = this.ticker(m);
        const key = tickerKey(t);
        if (this.sentTicker.get(id) === key) continue;
        this.sentTicker.set(id, key);
        delta[id] = t;
      }
      if (Object.keys(delta).length) this.out({ t: 'delta', channel: 'ticker', seq: this.nextSeq('ticker'), data: delta });
    }

    for (const marketId of this.dirtyBooks) {
      const channel: Channel = `book:${marketId}`;
      if (!this.subs.has(channel)) continue;
      const prev = this.sentBooks.get(marketId) ?? new Map<string, BookLevelChange>();
      const next = this.fullLevels(marketId);
      const changes: BookLevelChange[] = [];
      for (const [k, lvl] of next) {
        const old = prev.get(k);
        if (!old || old.shares !== lvl.shares || old.orders !== lvl.orders) changes.push(lvl);
      }
      for (const [k, old] of prev) if (!next.has(k)) changes.push({ ...old, shares: 0, orders: 0 });
      this.sentBooks.set(marketId, next);
      if (changes.length) this.out({ t: 'delta', channel, seq: this.nextSeq(channel), data: changes });
    }

    for (const [marketId, trades] of this.pendingTrades) {
      const channel: Channel = `trades:${marketId}`;
      if (this.subs.has(channel) && trades.length) this.out({ t: 'delta', channel, seq: this.nextSeq(channel), data: trades.reverse() });
    }

    if (this.accountDirty && this.subs.has('account')) {
      const delta: AccountDelta = { ...this.pendingAccount, account: { ...this.ex.getAccount(USER_ID) } };
      // Re-mark every live position so unrealized P&L tracks the market.
      const live = Object.values(this.ex.state.positions).filter((p) => p.accountId === USER_ID && !p.settled && p.shares + p.lockedShares > 0);
      for (const p of live) {
        const list = (delta.positions ??= []);
        if (!list.some((x) => x.marketId === p.marketId && x.outcome === p.outcome)) list.push(this.positionView(p));
      }
      this.out({ t: 'delta', channel: 'account', seq: this.nextSeq('account'), data: delta });
    } else if (this.subs.has('account') && this.dirtyMarkets.size) {
      // Prices moved: refresh marks for positions in those markets.
      const positions = Object.values(this.ex.state.positions)
        .filter((p) => p.accountId === USER_ID && !p.settled && p.shares + p.lockedShares > 0 && this.dirtyMarkets.has(p.marketId))
        .map((p) => this.positionView(p));
      if (positions.length) this.out({ t: 'delta', channel: 'account', seq: this.nextSeq('account'), data: { positions } satisfies AccountDelta });
    }

    if (this.feedDirty && this.subs.has('feed')) {
      this.out({ t: 'delta', channel: 'feed', seq: this.nextSeq('feed'), data: { mode: this.feed.mode, prices: { ...this.feed.prices } } satisfies FeedStatus });
    }

    this.dirtyBooks.clear();
    this.dirtyMarkets.clear();
    this.pendingTrades.clear();
    this.pendingAccount = {};
    this.accountDirty = false;
    this.feedDirty = false;
  }
}

function tickerKey(t: TickerEntry) {
  return `${t.price}|${t.bid ?? ''}|${t.ask ?? ''}|${t.change}|${t.volumeMicro}|${t.status}|${t.live ? `${t.live.homeScore}-${t.live.awayScore}-${t.live.minute}` : ''}`;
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
    const bucket = Math.floor(pt.t / bucketMs) * bucketMs;
    const time = Math.floor(bucket / 1000);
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
