/**
 * PULSE simulated exchange: a Central Limit Order Book (CLOB) + double-entry-style ledger
 * for binary YES/NO markets.
 *
 * Product rules (fee formula and rates, $4–$50 order limits, limit vs. market behaviour, $1 payout,
 * void refunds) live here and in fees.ts; docs/TRADING_ENGINE.md specifies every rule. Trading is
 * simulated: balances are demo USDC and no value moves on any chain.
 *
 * ── Single book per market ────────────────────────────────────────────────────────────────
 * All four order intents live in ONE book priced in YES cents:
 *     BUY  YES @ p  → BID  at p          SELL YES @ p → ASK at p
 *     SELL NO  @ q  → BID  at 100 − q    BUY  NO  @ q → ASK at 100 − q
 * A crossing bid/ask pair then means one of four things:
 *     BUY YES × BUY NO    → MINT:  both pay in; a new YES+NO pair is created, $1 goes to collateral
 *     SELL NO × SELL YES  → BURN:  both deliver shares; the pair is destroyed, $1 leaves collateral
 *     BUY YES × SELL YES  → TRANSFER YES between users
 *     SELL NO × BUY NO    → TRANSFER NO between users
 * Invariant: collateral[market] == $1 × YES shares outstanding == $1 × NO shares outstanding.
 *
 * ── Matching rules ────────────────────────────────────────────────────────────────
 *  1. Price-time priority: best price first; at equal price, earliest arrival (FIFO).
 *  2. Trades execute at the RESTING (maker) order's price. The taker gets any price improvement.
 *  3. LIMIT orders: match what crosses, rest the remainder (GTC) until filled or cancelled.
 *  4. MARKET orders: immediate-or-cancel. BUY is sized by a dollar amount including fees;
 *     SELL is sized in shares. Any unfilled remainder is cancelled. Not cancellable.
 *  5. Self-trade prevention: if an order would match the same account's resting order,
 *     the resting order is cancelled ("cancel oldest") and matching continues.
 *  6. BUY orders reserve cash for price + worst-case fee up front; SELL orders reserve shares.
 *     Reservation happens before matching, so a balance can never be spent twice.
 */

import { rateFor, reserveFeePerShare, tradeFee, type FeeCategory, type LiquidityRole } from './fees';
import { EngineError } from './errors';
import {
  MICRO_PER_CENT,
  MICRO_PER_USDC,
  PAYOUT_CENTS,
  isValidPrice,
  type Cents,
  type Micro,
} from './money';
import {
  FEE_CATEGORY_FOR,
  type Account,
  type Activity,
  type ActivityKind,
  type BookLevel,
  type BookSide,
  type BookSnapshot,
  type Fill,
  type Market,
  type Order,
  type Outcome,
  type PlaceOrderInput,
  type PlaceOrderResult,
  type Position,
  type PricePoint,
  type Side,
  type Trade,
} from './types';

export const MIN_ORDER_MICRO: Micro = 4 * MICRO_PER_USDC; // product rule: min $4 per order
export const MAX_ORDER_MICRO: Micro = 50 * MICRO_PER_USDC; // product rule: max $50 per order
export const TREASURY_ID = 'treasury';

const MAX_TRADES_PER_MARKET = 300;
const MAX_HISTORY_POINTS = 4000;
const MAX_ACTIVITY = 600;
const HISTORY_MIN_INTERVAL_MS = 2_000;

export interface MarketStats {
  lastPrice: Cents;
  volumeMicro: Micro;
  tradeCount: number;
}

/** Ladder of order ids per price, index = YES price in cents (1..99). */
interface BookState {
  bids: string[][];
  asks: string[][];
}

export interface ExchangeState {
  version: 2;
  nextId: number;
  nextSeq: number;
  /** Number of commands applied; the position in the command log. */
  commandSeq: number;
  /** All money that ever entered from outside (initial balances + deposits). Total money must equal this. */
  depositedMicro: Micro;
  /** Last journal entry number. Part of state so recovery continues the sequence exactly. */
  journalN?: number;
  markets: Record<string, Market>;
  accounts: Record<string, Account>;
  orders: Record<string, Order>;
  books: Record<string, BookState>;
  positions: Record<string, Position>;
  trades: Record<string, Trade[]>;
  history: Record<string, PricePoint[]>;
  stats: Record<string, MarketStats>;
  collateralMicro: Record<string, Micro>;
  activity: Activity[];
  /** `${accountId}|${clientOrderId}` → orderId, for idempotent submission. */
  clientOrders: Record<string, string>;
}

export type EngineEvent =
  | { type: 'book'; marketId: string }
  | { type: 'trade'; trade: Trade }
  | { type: 'order'; order: Order }
  | { type: 'position'; position: Position }
  | { type: 'account'; accountId: string }
  | { type: 'market'; marketId: string }
  | { type: 'activity'; activity: Activity };

/**
 * Ledger accounts. Every balance change in the engine is a transfer between two of these, so the
 * books are double-entry by construction: each transfer debits one account and credits another.
 *  - `cash:<account>`        spendable USDC
 *  - `locked:<account>`      USDC reserved by that account's live BUY orders
 *  - `collateral:<market>`   $1 per outstanding YES/NO pair
 *  - `world`                 outside money (initial balances, deposits); its balance is −depositedMicro
 *  - `clearing`              transient account used inside one trade; must net to 0 after each trade
 */
export type LedgerAccount = `cash:${string}` | `locked:${string}` | `collateral:${string}` | 'world' | 'clearing';

export interface JournalEntry {
  /** Monotonic within this engine instance. */
  n: number;
  /** Groups the transfers of one business event (an order, a trade, a settlement). */
  txn: string;
  from: LedgerAccount;
  to: LedgerAccount;
  amountMicro: Micro;
  reason: 'deposit' | 'reserve' | 'release' | 'fill' | 'proceeds' | 'fee' | 'mint' | 'burn' | 'payout' | 'refund' | 'void_residual';
  ts: number;
  commandSeq: number;
}

/** Every state-changing entry point, with its exact arguments. Replaying these reproduces the state. */
type Mutators = {
  createAccount: [id: string, name: string, cashMicro: Micro, opts: { isBot?: boolean; promoMicro?: Micro; now?: number }];
  deposit: [accountId: string, amountMicro: Micro, now: number];
  addMarket: [market: Market, initialHistory: PricePoint[]];
  purgeMarket: [marketId: string];
  patchMarket: [marketId: string, patch: MarketPatch];
  placeOrder: [accountId: string, input: PlaceOrderInput, now: number];
  cancelOrder: [accountId: string, orderId: string, now: number];
  replaceOrder: [accountId: string, orderId: string, change: ReplaceInput, now: number];
  closeMarket: [marketId: string, now: number];
  resolveMarket: [marketId: string, outcome: Outcome, now: number];
  voidMarket: [marketId: string, reason: string, now: number];
  samplePrice: [marketId: string, now: number];
  addActivity: [accountId: string, kind: ActivityKind, text: string, ts: number, extra: Partial<Activity>];
};
export type Command = { [K in keyof Mutators]: { c: K; a: Mutators[K] } }[keyof Mutators];

export interface MarketPatch {
  live?: Market['live'];
  updown?: Market['updown'];
}

export interface ReplaceInput {
  /** Idempotency key for the replacement order. */
  clientOrderId: string;
  price?: Cents;
  /** New size for the replacement (unfilled shares). Defaults to the old order's remaining shares. */
  shares?: number;
}

export interface ReplaceResult {
  cancelled: Order;
  placed: PlaceOrderResult;
}

export interface EngineHooks {
  /** Called once per successful top-level command, after it has been applied. */
  onCommand?: (cmd: Command, seq: number) => void;
  /** Called with the journal entries of each successful command (none for a rejected one). */
  onJournal?: (entries: JournalEntry[]) => void;
  /** Called with the change events of each successful command (for persistence projections). */
  onEvents?: (events: EngineEvent[]) => void;
}

function emptyLadder(): string[][] {
  return Array.from({ length: 100 }, () => []);
}

export function createEmptyState(): ExchangeState {
  return {
    version: 2,
    nextId: 1,
    nextSeq: 1,
    commandSeq: 0,
    depositedMicro: 0,
    markets: {},
    accounts: {},
    orders: {},
    books: {},
    positions: {},
    trades: {},
    history: {},
    stats: {},
    collateralMicro: {},
    activity: [],
    clientOrders: {},
  };
}

export const positionKey = (accountId: string, marketId: string, outcome: Outcome) =>
  `${accountId}|${marketId}|${outcome}`;

const ownPrice = (outcome: Outcome, yesPrice: Cents): Cents =>
  outcome === 'YES' ? yesPrice : PAYOUT_CENTS - yesPrice;

export function bookSideFor(outcome: Outcome, side: Side): BookSide {
  // BUY YES / SELL NO are both "long YES" → bid.  BUY NO / SELL YES are "short YES" → ask.
  return (outcome === 'YES') === (side === 'BUY') ? 'BID' : 'ASK';
}

export class Exchange {
  state: ExchangeState;
  private events: EngineEvent[] = [];
  private hooks: EngineHooks;
  private depth = 0;
  private journal: JournalEntry[] = [];
  private clearing = 0;

  constructor(state: ExchangeState = createEmptyState(), hooks: EngineHooks = {}) {
    this.state = state;
    this.hooks = hooks;
    if (!this.state.accounts[TREASURY_ID]) {
      this.state.accounts[TREASURY_ID] = {
        id: TREASURY_ID,
        name: 'Exchange treasury',
        isBot: true,
        cashMicro: 0,
        lockedMicro: 0,
        promoMicro: 0,
        createdAt: 0,
        volumeMicro: 0,
      };
    }
  }

  /** Hand accumulated change events to the transport layer. */
  drainEvents(): EngineEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  private emit(e: EngineEvent) {
    this.events.push(e);
  }

  private newId(prefix: string): string {
    return `${prefix}_${(this.state.nextId++).toString(36)}`;
  }

  setHooks(hooks: EngineHooks) {
    this.hooks = hooks;
  }

  /**
   * Run one state-changing command atomically from the caller's point of view:
   *  - nested calls (e.g. resolve → close → cancel) belong to the outermost command;
   *  - journal entries and events are released only if the command succeeds;
   *  - the command (with deep-copied arguments) is reported to onCommand for durable logging.
   * Validation always throws before mutation, so a rejected command changes nothing
   * (replaceOrder, the one multi-step command, restores a snapshot itself).
   */
  private command<K extends keyof Mutators, T>(c: K, a: Mutators[K], fn: () => T): T {
    if (this.depth > 0) return fn();
    const recorded = this.hooks.onCommand ? (structuredClone(a) as Mutators[K]) : a;
    const eventMark = this.events.length;
    this.depth = 1;
    this.journal = [];
    try {
      const result = fn();
      if (this.clearing !== 0) throw new EngineError('INTERNAL', `clearing account not flat (${this.clearing})`);
      this.state.commandSeq++;
      if (this.journal.length) this.hooks.onJournal?.(this.journal);
      if (this.hooks.onEvents && this.events.length > eventMark) this.hooks.onEvents(this.events.slice(eventMark));
      this.hooks.onCommand?.({ c, a: recorded } as Command, this.state.commandSeq);
      return result;
    } catch (e) {
      this.events.length = eventMark; // a rejected command leaves no events behind
      this.clearing = 0;
      throw e;
    } finally {
      this.depth = 0;
      this.journal = [];
    }
  }

  /** Re-apply a logged command (replay / recovery). */
  apply(cmd: Command): unknown {
    switch (cmd.c) {
      case 'createAccount':
        return this.createAccount(...cmd.a);
      case 'deposit':
        return this.deposit(...cmd.a);
      case 'addMarket':
        return this.addMarket(...cmd.a);
      case 'purgeMarket':
        return this.purgeMarket(...cmd.a);
      case 'patchMarket':
        return this.patchMarket(...cmd.a);
      case 'placeOrder':
        return this.placeOrder(...cmd.a);
      case 'cancelOrder':
        return this.cancelOrder(...cmd.a);
      case 'replaceOrder':
        return this.replaceOrder(...cmd.a);
      case 'closeMarket':
        return this.closeMarket(...cmd.a);
      case 'resolveMarket':
        return this.resolveMarket(...cmd.a);
      case 'voidMarket':
        return this.voidMarket(...cmd.a);
      case 'samplePrice':
        return this.samplePrice(...cmd.a);
      case 'addActivity':
        return this.addActivity(...cmd.a);
    }
  }

  /** The only way balances change: a journaled transfer between two ledger accounts. */
  private move(from: LedgerAccount, to: LedgerAccount, amount: Micro, reason: JournalEntry['reason'], txn: string, ts: number) {
    if (amount === 0) return;
    if (!Number.isSafeInteger(amount) || amount < 0) throw new EngineError('INTERNAL', `invalid transfer amount ${amount}`);
    this.adjust(from, -amount);
    this.adjust(to, amount);
    // The counter always advances (recovery must continue numbering exactly); the entry object is
    // only built when someone consumes the journal.
    this.state.journalN = (this.state.journalN ?? 0) + 1;
    if (this.hooks.onJournal) this.journal.push({ n: this.state.journalN, txn, from, to, amountMicro: amount, reason, ts, commandSeq: this.state.commandSeq + 1 });
  }

  private adjust(a: LedgerAccount, delta: Micro) {
    if (a === 'world') {
      this.state.depositedMicro -= delta;
      return;
    }
    if (a === 'clearing') {
      this.clearing += delta;
      return;
    }
    const i = a.indexOf(':');
    const kind = a.slice(0, i);
    const id = a.slice(i + 1);
    if (kind === 'collateral') {
      this.state.collateralMicro[id] = (this.state.collateralMicro[id] ?? 0) + delta;
      return;
    }
    const acc = this.state.accounts[id];
    if (!acc) throw new EngineError('INTERNAL', `ledger account for unknown account ${id}`);
    if (kind === 'cash') acc.cashMicro += delta;
    else acc.lockedMicro += delta;
  }

  // ── Setup ──────────────────────────────────────────────────────────────────────────────

  createAccount(id: string, name: string, cashMicro: Micro, opts: { isBot?: boolean; promoMicro?: Micro; now?: number } = {}): Account {
    const existing = this.state.accounts[id];
    if (existing) return existing;
    const o = { ...opts, now: opts.now ?? Date.now() };
    return this.command('createAccount', [id, name, cashMicro, o], () => this.createAccountImpl(id, name, cashMicro, o));
  }

  private createAccountImpl(id: string, name: string, cashMicro: Micro, opts: { isBot?: boolean; promoMicro?: Micro; now?: number }): Account {
    if (!Number.isSafeInteger(cashMicro) || cashMicro < 0) throw new EngineError('INVALID_SIZE', 'Initial balance must be a non-negative integer.');
    const acc: Account = {
      id,
      name,
      isBot: opts.isBot ?? false,
      cashMicro: 0,
      lockedMicro: 0,
      promoMicro: opts.promoMicro ?? 0,
      createdAt: opts.now ?? Date.now(),
      volumeMicro: 0,
    };
    this.state.accounts[id] = acc;
    this.move('world', `cash:${id}`, cashMicro, 'deposit', `acct:${id}`, opts.now ?? 0);
    if (!acc.isBot && cashMicro > 0) {
      this.addActivity(id, 'DEPOSIT', `Simulated deposit of demo USDC`, opts.now ?? Date.now(), { amountMicro: cashMicro });
    }
    return acc;
  }

  /** Simulated deposit of demo USDC. The only way new money enters the system. */
  deposit(accountId: string, amountMicro: Micro, now = Date.now()): Account {
    return this.command('deposit', [accountId, amountMicro, now], () => this.depositImpl(accountId, amountMicro, now));
  }

  private depositImpl(accountId: string, amountMicro: Micro, now: number): Account {
    if (!Number.isSafeInteger(amountMicro) || amountMicro <= 0) throw new EngineError('INVALID_SIZE', 'Deposit must be positive.');
    const acc = this.getAccount(accountId);
    this.move('world', `cash:${accountId}`, amountMicro, 'deposit', `dep:${this.state.commandSeq + 1}`, now);
    if (!acc.isBot) this.addActivity(accountId, 'DEPOSIT', 'Simulated deposit of demo USDC', now, { amountMicro });
    this.emit({ type: 'account', accountId });
    return acc;
  }

  addMarket(market: Market, initialHistory: PricePoint[] = []): void {
    this.command('addMarket', [market, initialHistory], () => this.addMarketImpl(market, initialHistory));
  }

  private addMarketImpl(market: Market, initialHistory: PricePoint[]): void {
    if (this.state.markets[market.id]) throw new EngineError('INTERNAL', `market ${market.id} already exists`);
    this.state.markets[market.id] = market;
    this.state.books[market.id] = { bids: emptyLadder(), asks: emptyLadder() };
    this.state.trades[market.id] = [];
    this.state.history[market.id] = initialHistory.slice(-MAX_HISTORY_POINTS);
    const last = initialHistory.at(-1)?.yes ?? 50;
    this.state.stats[market.id] = { lastPrice: last, volumeMicro: 0, tradeCount: 0 };
    this.state.collateralMicro[market.id] = 0;
    this.emit({ type: 'market', marketId: market.id });
  }

  /** Remove a finished market and everything attached to it (used to recycle Up/Down rounds). */
  purgeMarket(marketId: string): void {
    const m = this.state.markets[marketId];
    if (!m || m.status === 'OPEN' || m.status === 'CLOSED') return;
    this.command('purgeMarket', [marketId], () => this.purgeMarketImpl(marketId));
  }

  /** Update display metadata (live score, settlement price). Never touches money. */
  patchMarket(marketId: string, patch: MarketPatch): void {
    this.command('patchMarket', [marketId, patch], () => {
      const m = this.getMarket(marketId);
      if (patch.live) m.live = { ...patch.live };
      if (patch.updown) m.updown = { ...patch.updown };
      this.emit({ type: 'market', marketId });
    });
  }

  private purgeMarketImpl(marketId: string): void {
    for (const [k, p] of Object.entries(this.state.positions)) {
      if (p.marketId === marketId && this.state.accounts[p.accountId]?.isBot) delete this.state.positions[k];
    }
    for (const [id, o] of Object.entries(this.state.orders)) {
      if (o.marketId === marketId && this.state.accounts[o.accountId]?.isBot) delete this.state.orders[id];
    }
    delete this.state.books[marketId];
    delete this.state.history[marketId];
    this.state.trades[marketId] = [];
  }

  // ── Queries ────────────────────────────────────────────────────────────────────────────

  getMarket(id: string): Market {
    const m = this.state.markets[id];
    if (!m) throw new EngineError('MARKET_NOT_FOUND', 'Market not found.');
    return m;
  }

  getAccount(id: string): Account {
    const a = this.state.accounts[id];
    if (!a) throw new EngineError('ACCOUNT_NOT_FOUND', 'Account not found.');
    return a;
  }

  getPosition(accountId: string, marketId: string, outcome: Outcome): Position | undefined {
    return this.state.positions[positionKey(accountId, marketId, outcome)];
  }

  private ensurePosition(accountId: string, marketId: string, outcome: Outcome, now: number): Position {
    const key = positionKey(accountId, marketId, outcome);
    let p = this.state.positions[key];
    if (!p) {
      p = {
        accountId,
        marketId,
        outcome,
        shares: 0,
        lockedShares: 0,
        costMicro: 0,
        realizedPnlMicro: 0,
        feesPaidMicro: 0,
        boughtShares: 0,
        openedAt: now,
        updatedAt: now,
      };
      this.state.positions[key] = p;
    }
    return p;
  }

  bestBid(marketId: string): Cents | undefined {
    const book = this.state.books[marketId];
    if (!book) return undefined;
    for (let p = 99; p >= 1; p--) if (book.bids[p]!.length > 0) return p;
    return undefined;
  }

  bestAsk(marketId: string): Cents | undefined {
    const book = this.state.books[marketId];
    if (!book) return undefined;
    for (let p = 1; p <= 99; p++) if (book.asks[p]!.length > 0) return p;
    return undefined;
  }

  /**
   * Displayed probability: the midpoint when the spread is tight, otherwise the last trade.
   * (A wide spread makes the midpoint meaningless, so we fall back to where it last traded.)
   */
  displayPrice(marketId: string): Cents {
    const bid = this.bestBid(marketId);
    const ask = this.bestAsk(marketId);
    const last = this.state.stats[marketId]?.lastPrice ?? 50;
    if (bid !== undefined && ask !== undefined && ask - bid <= 10) return Math.round((bid + ask) / 2);
    return last;
  }

  bookSnapshot(marketId: string, depth = 12): BookSnapshot {
    const book = this.state.books[marketId];
    const bids: BookLevel[] = [];
    const asks: BookLevel[] = [];
    if (book) {
      for (let p = 99; p >= 1 && bids.length < depth; p--) {
        const lvl = this.levelAt(book.bids[p]!, p);
        if (lvl) bids.push(lvl);
      }
      for (let p = 1; p <= 99 && asks.length < depth; p++) {
        const lvl = this.levelAt(book.asks[p]!, p);
        if (lvl) asks.push(lvl);
      }
    }
    return { marketId, bids, asks };
  }

  private levelAt(queue: string[], price: Cents): BookLevel | undefined {
    if (queue.length === 0) return undefined;
    let shares = 0;
    for (const id of queue) {
      const o = this.state.orders[id];
      if (o) shares += o.shares - o.filledShares;
    }
    return { price, shares, orders: queue.length };
  }

  openOrders(accountId: string): Order[] {
    return Object.values(this.state.orders)
      .filter((o) => o.accountId === accountId && (o.status === 'OPEN' || o.status === 'PARTIAL'))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  // ── Order entry ────────────────────────────────────────────────────────────────────────

  placeOrder(accountId: string, input: PlaceOrderInput, now = Date.now()): PlaceOrderResult {
    // 1. Idempotency: a retried submission with the same clientOrderId returns the original order
    //    and is not a new command (nothing is logged or changed).
    const prior = this.findByClientOrderId(accountId, input.clientOrderId);
    if (prior) return { order: { ...prior }, fills: [], duplicate: true };
    return this.command('placeOrder', [accountId, input, now], () => this.placeOrderImpl(accountId, input, now));
  }

  private findByClientOrderId(accountId: string, clientOrderId: string): Order | undefined {
    const id = this.state.clientOrders[`${accountId}|${clientOrderId}`];
    return id ? this.state.orders[id] : undefined;
  }

  private placeOrderImpl(accountId: string, input: PlaceOrderInput, now: number): PlaceOrderResult {
    const idemKey = `${accountId}|${input.clientOrderId}`;

    const account = this.getAccount(accountId);
    const market = this.getMarket(input.marketId);
    if (market.status !== 'OPEN' || now >= market.closesAt) {
      throw new EngineError('MARKET_NOT_OPEN', 'This market is closed for trading.');
    }
    const feeCategory = FEE_CATEGORY_FOR[market.category];
    const isBot = account.isBot;

    // 2. Normalise to a limit price in the order's own outcome terms.
    let limit: Cents;
    if (input.type === 'LIMIT') {
      if (input.price === undefined || !isValidPrice(input.price)) {
        throw new EngineError('INVALID_PRICE', 'Price must be a whole number of cents between 1¢ and 99¢.');
      }
      limit = input.price;
    } else {
      if (input.price !== undefined && !isValidPrice(input.price)) {
        throw new EngineError('INVALID_PRICE', 'Worst acceptable price must be between 1¢ and 99¢.');
      }
      limit = input.price ?? (input.side === 'BUY' ? 99 : 1);
    }
    const bookSide = bookSideFor(input.outcome, input.side);
    const yesLimit = input.outcome === 'YES' ? limit : PAYOUT_CENTS - limit;

    const order: Order = {
      id: '',
      clientOrderId: input.clientOrderId,
      accountId,
      marketId: market.id,
      outcome: input.outcome,
      side: input.side,
      type: input.type,
      price: limit,
      shares: 0,
      filledShares: 0,
      spentMicro: 0,
      reservedMicro: 0,
      status: 'OPEN',
      createdAt: now,
      updatedAt: now,
      seq: 0,
    };

    // 3. Validate size and reserve funds/shares BEFORE touching the book.
    if (input.side === 'BUY' && input.type === 'MARKET') {
      const amount = input.amountMicro;
      if (amount === undefined || !Number.isSafeInteger(amount) || amount <= 0) {
        throw new EngineError('INVALID_SIZE', 'Enter a dollar amount.');
      }
      if (!isBot) this.checkOrderLimits(amount);
      if (amount > account.cashMicro) {
        throw new EngineError('INSUFFICIENT_BALANCE', 'Insufficient USDC balance for this order.');
      }
      this.assertCrossingLiquidity(market.id, bookSide, yesLimit, input.price !== undefined, accountId);
      order.budgetMicro = amount;
      order.shares = Number.MAX_SAFE_INTEGER; // bounded by budget during matching
      this.reserveCash(account, order, amount);
    } else {
      const shares = input.shares;
      if (shares === undefined || !Number.isSafeInteger(shares) || shares <= 0) {
        throw new EngineError('INVALID_SIZE', 'Shares must be a whole number greater than zero.');
      }
      order.shares = shares;
      if (input.side === 'BUY') {
        const value = shares * limit * MICRO_PER_CENT;
        if (!isBot) this.checkOrderLimits(value);
        const reserve = shares * (limit * MICRO_PER_CENT + reserveFeePerShare(limit, feeCategory));
        if (reserve > account.cashMicro) {
          throw new EngineError('INSUFFICIENT_BALANCE', 'Insufficient USDC balance (price + max fee) for this order.');
        }
        if (input.type === 'MARKET') this.assertCrossingLiquidity(market.id, bookSide, yesLimit, input.price !== undefined, accountId);
        this.reserveCash(account, order, reserve);
      } else {
        const pos = this.getPosition(accountId, market.id, input.outcome);
        const available = pos?.shares ?? 0;
        if (shares > available) {
          throw new EngineError('INSUFFICIENT_SHARES', `You only have ${available} ${input.outcome} shares available to sell.`);
        }
        if (input.type === 'MARKET') this.assertCrossingLiquidity(market.id, bookSide, yesLimit, input.price !== undefined, accountId);
        if (!isBot) {
          const refPrice = input.type === 'LIMIT' ? limit : this.referencePrice(market.id, input.outcome, 'SELL');
          const value = shares * refPrice * MICRO_PER_CENT;
          // Selling an ENTIRE position is exempt from the $4 minimum so small leftovers can
          // always be exited.
          if (value > MAX_ORDER_MICRO) {
            throw new EngineError('ABOVE_MAX_ORDER', 'Maximum order size is $50. Sell in smaller parts.');
          }
          if (value < MIN_ORDER_MICRO && shares !== available) {
            throw new EngineError('BELOW_MIN_ORDER', 'Minimum order size is $4 (or sell your whole position).');
          }
        }
        pos!.shares -= shares;
        pos!.lockedShares += shares;
        pos!.updatedAt = now;
      }
    }

    // 4. Accepted: assign identity and time priority.
    order.id = this.newId('ord');
    order.seq = this.state.nextSeq++;
    this.state.orders[order.id] = order;
    this.state.clientOrders[idemKey] = order.id;
    if (!isBot) {
      this.addActivity(accountId, 'ORDER_PLACED', describeOrder(order, market), now, { marketId: market.id, orderId: order.id });
    }

    // 5. Match.
    const fills = this.match(order, bookSide, yesLimit, now);

    // 6. Rest or cancel the remainder.
    const remaining = order.shares - order.filledShares;
    if (order.type === 'LIMIT') {
      if (remaining > 0) {
        const book = this.state.books[market.id]!;
        (bookSide === 'BID' ? book.bids : book.asks)[yesLimit]!.push(order.id);
        this.emit({ type: 'book', marketId: market.id });
      }
    } else {
      if (order.budgetMicro !== undefined) order.shares = order.filledShares; // market BUY: size is what the budget bought
      if (order.status !== 'FILLED') {
        order.status = 'CANCELLED';
        order.cancelReason = 'IOC_REMAINDER';
      }
      this.releaseRemainder(order, now);
      if (order.filledShares > 0 && order.filledShares === order.shares) {
        order.status = 'FILLED';
        delete order.cancelReason;
      }
    }
    order.updatedAt = now;
    this.emit({ type: 'order', order: { ...order } });
    this.emit({ type: 'account', accountId });
    this.pruneIfBotTerminal(order);
    return { order: { ...order }, fills, duplicate: false };
  }

  private checkOrderLimits(valueMicro: Micro) {
    if (valueMicro < MIN_ORDER_MICRO) throw new EngineError('BELOW_MIN_ORDER', 'Minimum order size is $4.');
    if (valueMicro > MAX_ORDER_MICRO) throw new EngineError('ABOVE_MAX_ORDER', 'Maximum order size is $50.');
  }

  /** Best price the given action would currently execute at, in own-outcome cents. */
  referencePrice(marketId: string, outcome: Outcome, side: Side): Cents {
    const bookSide = bookSideFor(outcome, side);
    const yes = bookSide === 'BID' ? this.bestAsk(marketId) : this.bestBid(marketId);
    const fallback = this.displayPrice(marketId);
    return ownPrice(outcome, yes ?? fallback);
  }

  private assertCrossingLiquidity(marketId: string, bookSide: BookSide, yesLimit: Cents, guarded: boolean, accountId: string) {
    const book = this.state.books[marketId]!;
    const ladder = bookSide === 'BID' ? book.asks : book.bids;
    let anyLiquidity = false;
    for (let p = 1; p <= 99; p++) {
      const queue = ladder[p]!;
      if (!queue.some((id) => this.state.orders[id]?.accountId !== accountId)) continue;
      anyLiquidity = true;
      if (bookSide === 'BID' ? p <= yesLimit : p >= yesLimit) return;
    }
    if (anyLiquidity && guarded) {
      throw new EngineError('PRICE_MOVED', 'The price moved past your limit. Review the new price and try again.');
    }
    throw new EngineError('NO_LIQUIDITY', 'There are no orders to trade against right now. Try a limit order.');
  }

  private reserveCash(account: Account, order: Order, amount: Micro) {
    this.move(`cash:${account.id}`, `locked:${account.id}`, amount, 'reserve', `cmd:${this.state.commandSeq + 1}`, order.createdAt);
    order.reservedMicro = amount;
  }

  private match(taker: Order, takerSide: BookSide, yesLimit: Cents, now: number): Fill[] {
    const fills: Fill[] = [];
    const book = this.state.books[taker.marketId]!;
    const market = this.state.markets[taker.marketId]!;
    const feeCategory = FEE_CATEGORY_FOR[market.category];
    const takerFeeBps = rateFor(feeCategory, 'TAKER');

    // Walk the opposite ladder from the best price inward.
    const step = takerSide === 'BID' ? 1 : -1;
    let price = takerSide === 'BID' ? 1 : 99;
    const ladder = takerSide === 'BID' ? book.asks : book.bids;

    while (taker.filledShares < taker.shares) {
      while (price >= 1 && price <= 99 && ladder[price]!.length === 0) price += step;
      if (price < 1 || price > 99) break;
      if (takerSide === 'BID' ? price > yesLimit : price < yesLimit) break;

      const queue = ladder[price]!;
      const makerId = queue[0]!;
      const maker = this.state.orders[makerId];
      if (!maker) {
        queue.shift();
        continue;
      }
      if (maker.accountId === taker.accountId) {
        queue.shift();
        this.cancelResting(maker, 'SELF_TRADE', now);
        continue;
      }

      let qty = Math.min(taker.shares - taker.filledShares, maker.shares - maker.filledShares);
      if (taker.budgetMicro !== undefined) {
        const p = ownPrice(taker.outcome, price);
        const perShare = p * MICRO_PER_CENT + tradeFee(1, p, takerFeeBps);
        const affordable = Math.floor((taker.budgetMicro - taker.spentMicro) / perShare);
        qty = Math.min(qty, affordable);
        if (qty <= 0) break;
      }

      fills.push(this.execute(maker, taker, price, qty, now));
      if (maker.filledShares === maker.shares) queue.shift();
    }
    return fills;
  }

  private execute(maker: Order, taker: Order, yesPrice: Cents, shares: number, now: number): Fill {
    const market = this.state.markets[maker.marketId]!;
    const feeCategory = FEE_CATEGORY_FOR[market.category];
    const tradeId = this.newId('trd');

    // Each leg settles against a transient `clearing` account; after the collateral and fee
    // transfers below, clearing must be exactly zero (checked when the command finishes):
    //   MINT:     buyers paid x and (100−x) per share → $1/share moves clearing → collateral
    //   BURN:     $1/share moves collateral → clearing → sellers (x and 100−x)
    //   TRANSFER: the buyer's payment to clearing equals the seller's proceeds from it
    //   Fees:     both fees move clearing → treasury cash, exactly once per fill
    const makerFee = this.settleLeg(maker, 'MAKER', yesPrice, shares, feeCategory, now, tradeId);
    const takerFee = this.settleLeg(taker, 'TAKER', yesPrice, shares, feeCategory, now, tradeId);

    let kind: Trade['kind'];
    if (maker.side === 'BUY' && taker.side === 'BUY') {
      kind = 'MINT';
      this.move('clearing', `collateral:${market.id}`, shares * MICRO_PER_USDC, 'mint', tradeId, now);
    } else if (maker.side === 'SELL' && taker.side === 'SELL') {
      kind = 'BURN';
      this.move(`collateral:${market.id}`, 'clearing', shares * MICRO_PER_USDC, 'burn', tradeId, now);
    } else {
      kind = taker.outcome === 'YES' ? 'TRANSFER_YES' : 'TRANSFER_NO';
    }
    this.move('clearing', `cash:${TREASURY_ID}`, makerFee + takerFee, 'fee', tradeId, now);

    const trade: Trade = {
      id: tradeId,
      marketId: market.id,
      yesPrice,
      shares,
      takerOutcome: taker.outcome,
      takerSide: taker.side,
      kind,
      makerOrderId: maker.id,
      takerOrderId: taker.id,
      makerAccountId: maker.accountId,
      takerAccountId: taker.accountId,
      makerFeeMicro: makerFee,
      takerFeeMicro: takerFee,
      ts: now,
    };
    const tape = this.state.trades[market.id]!;
    tape.push(trade);
    if (tape.length > MAX_TRADES_PER_MARKET) tape.splice(0, tape.length - MAX_TRADES_PER_MARKET);

    const stats = this.state.stats[market.id]!;
    stats.lastPrice = yesPrice;
    stats.volumeMicro += shares * ownPrice(taker.outcome, yesPrice) * MICRO_PER_CENT;
    stats.tradeCount += 1;
    this.recordPrice(market.id, yesPrice, now);

    for (const o of [maker, taker]) {
      o.status = o.filledShares === o.shares ? 'FILLED' : 'PARTIAL';
      o.updatedAt = now;
      const acc = this.state.accounts[o.accountId]!;
      acc.volumeMicro += shares * ownPrice(o.outcome, yesPrice) * MICRO_PER_CENT;
      this.emit({ type: 'account', accountId: o.accountId });
      if (!acc.isBot) {
        const kindText: ActivityKind = o.status === 'FILLED' ? 'ORDER_FILLED' : 'ORDER_PARTIAL';
        this.addActivity(
          o.accountId,
          kindText,
          `${o.side === 'BUY' ? 'Bought' : 'Sold'} ${shares} ${o.outcome} @ ${ownPrice(o.outcome, yesPrice)}¢`,
          now,
          { marketId: market.id, orderId: o.id, tradeId },
        );
      }
    }
    this.emit({ type: 'order', order: { ...maker } });
    this.emit({ type: 'trade', trade });
    this.emit({ type: 'book', marketId: market.id });
    this.pruneIfBotTerminal(maker);

    return { tradeId, shares, price: ownPrice(taker.outcome, yesPrice), feeMicro: takerFee, role: 'TAKER' };
  }

  /** Move cash/shares for one side of a fill. Returns the fee charged. */
  private settleLeg(o: Order, role: LiquidityRole, yesPrice: Cents, shares: number, feeCategory: FeeCategory, now: number, tradeId: string): Micro {
    const p = ownPrice(o.outcome, yesPrice);
    const gross = shares * p * MICRO_PER_CENT;
    const fee = tradeFee(shares, p, rateFor(feeCategory, role));
    const pos = this.ensurePosition(o.accountId, o.marketId, o.outcome, now);

    if (o.side === 'BUY') {
      const cost = gross + fee;
      // Release this fill's share of the reservation, then charge the actual cost.
      const release =
        o.budgetMicro !== undefined
          ? cost
          : Math.min(o.reservedMicro, shares * (o.price * MICRO_PER_CENT + reserveFeePerShare(o.price, feeCategory)));
      if (release < cost) throw new EngineError('INTERNAL', 'Reservation below fill cost (invariant violated).');
      o.reservedMicro -= release;
      // Pay from the reservation; any price improvement / unused fee reserve returns to cash.
      this.move(`locked:${o.accountId}`, 'clearing', cost, 'fill', tradeId, now);
      this.move(`locked:${o.accountId}`, `cash:${o.accountId}`, release - cost, 'release', tradeId, now);
      o.spentMicro += cost;
      pos.shares += shares;
      pos.boughtShares += shares;
      pos.costMicro += gross;
      pos.feesPaidMicro += fee;
      pos.realizedPnlMicro -= fee;
    } else {
      const held = pos.shares + pos.lockedShares;
      const removedCost = held > 0 ? Math.round((pos.costMicro * shares) / held) : 0;
      pos.lockedShares -= shares;
      pos.costMicro -= removedCost;
      this.move('clearing', `cash:${o.accountId}`, gross - fee, 'proceeds', tradeId, now);
      o.spentMicro += fee;
      pos.feesPaidMicro += fee;
      pos.realizedPnlMicro += gross - removedCost - fee;
    }
    o.filledShares += shares;
    pos.updatedAt = now;
    this.emit({ type: 'position', position: { ...pos } });
    return fee;
  }

  private recordPrice(marketId: string, yes: Cents, now: number) {
    const h = this.state.history[marketId];
    if (!h) return;
    const last = h.at(-1);
    if (last && now - last.t < HISTORY_MIN_INTERVAL_MS) {
      last.yes = yes; // coalesce bursts into one point
      return;
    }
    h.push({ t: now, yes });
    if (h.length > MAX_HISTORY_POINTS) h.splice(0, h.length - MAX_HISTORY_POINTS);
  }

  /** Called periodically so charts move even when the book drifts without trades. */
  samplePrice(marketId: string, now: number) {
    const m = this.state.markets[marketId];
    if (!m || m.status !== 'OPEN') return;
    this.command('samplePrice', [marketId, now], () => this.recordPrice(marketId, this.displayPrice(marketId), now));
  }

  // ── Cancellation ───────────────────────────────────────────────────────────────────────

  cancelOrder(accountId: string, orderId: string, now = Date.now()): Order {
    return this.command('cancelOrder', [accountId, orderId, now], () => this.cancelOrderImpl(accountId, orderId, now));
  }

  /**
   * Cancel/replace a resting limit order as ONE atomic command: the old order is cancelled and its
   * reservation released, then the replacement is placed (and may match immediately). If the
   * replacement is rejected (e.g. insufficient balance), the state is restored exactly and the old
   * order keeps its place in the queue. The replacement has new time priority.
   */
  replaceOrder(accountId: string, orderId: string, change: ReplaceInput, now = Date.now()): ReplaceResult {
    const prior = this.findByClientOrderId(accountId, change.clientOrderId);
    if (prior) {
      const old = this.state.orders[orderId];
      return { cancelled: old ? { ...old } : ({ ...prior } as Order), placed: { order: { ...prior }, fills: [], duplicate: true } };
    }
    return this.command('replaceOrder', [accountId, orderId, change, now], () => {
      const old = this.state.orders[orderId];
      if (!old) throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      if (old.accountId !== accountId) throw new EngineError('FORBIDDEN', 'You can only change your own orders.');
      const remaining = old.shares - old.filledShares;
      const input: PlaceOrderInput = {
        clientOrderId: change.clientOrderId,
        marketId: old.marketId,
        outcome: old.outcome,
        side: old.side,
        type: 'LIMIT',
        price: change.price ?? old.price,
        shares: change.shares ?? remaining,
      };
      if (input.price === old.price && input.shares === remaining) {
        throw new EngineError('INVALID_SIZE', 'Nothing to change: same price and size.');
      }
      const snapshot = structuredClone(this.state);
      try {
        const cancelled = this.cancelOrderImpl(accountId, orderId, now);
        const placed = this.placeOrderImpl(accountId, input, now);
        return { cancelled, placed };
      } catch (e) {
        this.state = snapshot; // restore exactly, including queue position of the old order
        throw e;
      }
    });
  }

  private cancelOrderImpl(accountId: string, orderId: string, now: number): Order {
    const o = this.state.orders[orderId];
    if (!o) throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
    if (o.accountId !== accountId) throw new EngineError('FORBIDDEN', 'You can only cancel your own orders.');
    if (o.type !== 'LIMIT' || (o.status !== 'OPEN' && o.status !== 'PARTIAL')) {
      // Covers the cancel/fill race: if the order filled first, the cancel is rejected cleanly.
      throw new EngineError('ORDER_NOT_CANCELLABLE', `This order is ${o.status.toLowerCase()} and can no longer be cancelled.`);
    }
    const book = this.state.books[o.marketId]!;
    const yes = o.outcome === 'YES' ? o.price : PAYOUT_CENTS - o.price;
    const queue = (bookSideFor(o.outcome, o.side) === 'BID' ? book.bids : book.asks)[yes]!;
    const idx = queue.indexOf(o.id);
    if (idx >= 0) queue.splice(idx, 1);
    this.cancelResting(o, 'USER', now);
    return { ...o };
  }

  private cancelResting(o: Order, reason: Order['cancelReason'] & string, now: number) {
    o.status = 'CANCELLED';
    o.cancelReason = reason;
    o.updatedAt = now;
    this.releaseRemainder(o, now);
    const acc = this.state.accounts[o.accountId]!;
    if (!acc.isBot) {
      const m = this.state.markets[o.marketId];
      this.addActivity(o.accountId, 'ORDER_CANCELLED', `Cancelled ${describeOrder(o, m)}${reason === 'USER' ? '' : ` (${reason.toLowerCase().replace('_', ' ')})`}`, now, {
        marketId: o.marketId,
        orderId: o.id,
      });
    }
    this.emit({ type: 'order', order: { ...o } });
    this.emit({ type: 'account', accountId: o.accountId });
    this.emit({ type: 'book', marketId: o.marketId });
    this.pruneIfBotTerminal(o);
  }

  /** Return whatever an order still holds in reserve to the owner. */
  private releaseRemainder(o: Order, now: number) {
    if (o.side === 'BUY') {
      this.move(`locked:${o.accountId}`, `cash:${o.accountId}`, o.reservedMicro, 'release', `cmd:${this.state.commandSeq + 1}`, now);
      o.reservedMicro = 0;
    } else {
      const unfilled = o.shares - o.filledShares;
      if (unfilled > 0) {
        const pos = this.ensurePosition(o.accountId, o.marketId, o.outcome, now);
        pos.lockedShares -= unfilled;
        pos.shares += unfilled;
        pos.updatedAt = now;
        this.emit({ type: 'position', position: { ...pos } });
      }
    }
  }

  private pruneIfBotTerminal(o: Order) {
    if (o.status === 'OPEN' || o.status === 'PARTIAL') return;
    if (!this.state.accounts[o.accountId]?.isBot) return;
    delete this.state.orders[o.id];
    delete this.state.clientOrders[`${o.accountId}|${o.clientOrderId}`];
  }

  // ── Lifecycle: close, resolve, void ────────────────────────────────────────────────────

  closeMarket(marketId: string, now = Date.now()) {
    const m = this.getMarket(marketId);
    if (m.status !== 'OPEN') return;
    this.command('closeMarket', [marketId, now], () => this.closeMarketImpl(marketId, now));
  }

  private closeMarketImpl(marketId: string, now: number) {
    const m = this.getMarket(marketId);
    for (const o of Object.values(this.state.orders)) {
      if (o.marketId === marketId && (o.status === 'OPEN' || o.status === 'PARTIAL')) this.cancelResting(o, 'MARKET_CLOSED', now);
    }
    const book = this.state.books[marketId];
    if (book) {
      book.bids = emptyLadder();
      book.asks = emptyLadder();
    }
    m.status = 'CLOSED';
    this.emit({ type: 'market', marketId });
    this.emit({ type: 'book', marketId });
  }

  /** Pay $1 per winning share from collateral; losing shares settle at zero. */
  resolveMarket(marketId: string, outcome: Outcome, now = Date.now()) {
    const m = this.getMarket(marketId);
    if (m.status === 'RESOLVED' || m.status === 'VOID') return;
    this.command('resolveMarket', [marketId, outcome, now], () => this.resolveMarketImpl(marketId, outcome, now));
  }

  private resolveMarketImpl(marketId: string, outcome: Outcome, now: number) {
    const m = this.getMarket(marketId);
    if (m.status === 'OPEN') this.closeMarketImpl(marketId, now);
    for (const p of Object.values(this.state.positions)) {
      if (p.marketId !== marketId || p.settled) continue;
      const held = p.shares + p.lockedShares;
      const payout = p.outcome === outcome ? held * MICRO_PER_USDC : 0;
      const acc = this.state.accounts[p.accountId]!;
      this.move(`collateral:${marketId}`, `cash:${p.accountId}`, payout, 'payout', `settle:${marketId}`, now);
      p.realizedPnlMicro += payout - p.costMicro;
      p.costMicro = 0;
      p.shares = 0;
      p.lockedShares = 0;
      p.settled = { outcome, payoutMicro: payout, ts: now };
      p.updatedAt = now;
      this.emit({ type: 'position', position: { ...p } });
      this.emit({ type: 'account', accountId: p.accountId });
      if (!acc.isBot && held > 0) {
        this.addActivity(
          p.accountId,
          payout > 0 ? 'SETTLED_WIN' : 'SETTLED_LOSS',
          payout > 0 ? `Won: ${held} ${p.outcome} shares paid $1.00 each` : `Lost: ${held} ${p.outcome} shares settled at $0`,
          now,
          { marketId, amountMicro: payout },
        );
      }
    }
    m.status = 'RESOLVED';
    m.outcome = outcome;
    m.resolvedAt = now;
    this.state.stats[marketId]!.lastPrice = outcome === 'YES' ? 99 : 1;
    this.emit({ type: 'market', marketId });
  }

  /**
   * Void: every holder is refunded their remaining stake (cost basis). A "full refund of
   * your stake". Collateral ($1/pair) rarely equals the sum of stakes after secondary trading, so the
   * treasury absorbs the difference.
   */
  voidMarket(marketId: string, reason: string, now = Date.now()) {
    const m = this.getMarket(marketId);
    if (m.status === 'RESOLVED' || m.status === 'VOID') return;
    this.command('voidMarket', [marketId, reason, now], () => this.voidMarketImpl(marketId, reason, now));
  }

  private voidMarketImpl(marketId: string, reason: string, now: number) {
    const m = this.getMarket(marketId);
    if (m.status === 'OPEN') this.closeMarketImpl(marketId, now);
    const txn = `void:${marketId}`;
    for (const p of Object.values(this.state.positions)) {
      if (p.marketId !== marketId || p.settled) continue;
      const held = p.shares + p.lockedShares;
      const refund = p.costMicro;
      const acc = this.state.accounts[p.accountId]!;
      this.move(`collateral:${marketId}`, `cash:${p.accountId}`, refund, 'refund', txn, now);
      p.costMicro = 0;
      p.shares = 0;
      p.lockedShares = 0;
      p.settled = { outcome: 'VOID', payoutMicro: refund, ts: now };
      p.updatedAt = now;
      this.emit({ type: 'position', position: { ...p } });
      this.emit({ type: 'account', accountId: p.accountId });
      if (!acc.isBot && held > 0) {
        this.addActivity(p.accountId, 'VOID_REFUND', `Market voided (${reason}): stake refunded`, now, { marketId, amountMicro: refund });
      }
    }
    // Stakes rarely equal $1 × pairs after secondary trading: the treasury takes any surplus or
    // funds any shortfall, leaving collateral exactly 0.
    const residual = this.state.collateralMicro[marketId] ?? 0;
    if (residual > 0) this.move(`collateral:${marketId}`, `cash:${TREASURY_ID}`, residual, 'void_residual', txn, now);
    else if (residual < 0) this.move(`cash:${TREASURY_ID}`, `collateral:${marketId}`, -residual, 'void_residual', txn, now);
    m.status = 'VOID';
    m.voidReason = reason;
    m.resolvedAt = now;
    this.emit({ type: 'market', marketId });
  }

  // ── Activity log ───────────────────────────────────────────────────────────────────────

  addActivity(accountId: string, kind: ActivityKind, text: string, ts: number, extra: Partial<Activity> = {}): Activity {
    return this.command('addActivity', [accountId, kind, text, ts, extra], () => this.addActivityImpl(accountId, kind, text, ts, extra));
  }

  private addActivityImpl(accountId: string, kind: ActivityKind, text: string, ts: number, extra: Partial<Activity>): Activity {
    const a: Activity = { id: this.newId('act'), accountId, kind, ts, text, ...extra };
    this.state.activity.push(a);
    if (this.state.activity.length > MAX_ACTIVITY) this.state.activity.splice(0, this.state.activity.length - MAX_ACTIVITY);
    this.emit({ type: 'activity', activity: a });
    return a;
  }
}

function describeOrder(o: Order, m: Market | undefined): string {
  const what = `${o.side === 'BUY' ? 'Buy' : 'Sell'} ${o.outcome}`;
  const size =
    o.budgetMicro !== undefined ? `$${(o.budgetMicro / MICRO_PER_USDC).toFixed(2)}` : `${o.shares} shares`;
  const px = o.type === 'LIMIT' ? ` @ ${o.price}¢ limit` : ' at market';
  return `${what} · ${size}${px}${m ? ` · ${m.question}` : ''}`;
}

// ── Invariant checks (used by tests and by the worker in development) ────────────────────

export interface InvariantReport {
  ok: boolean;
  problems: string[];
  totalMicro: Micro;
}

/**
 * Reconciliation. Verifies, from first principles:
 *  1. Conservation: Σ(cash + locked) over accounts + Σ collateral == depositedMicro (money only
 *     enters via createAccount/deposit and never leaves the system).
 *  2. No account has negative cash or locked funds (the treasury may fund void shortfalls).
 *  3. Each account's locked cash == Σ reservedMicro of its live BUY orders.
 *  4. Each position's locked shares == unfilled shares of its live SELL orders.
 *  5. Per open market: YES outstanding == NO outstanding == collateral / $1.
 */
export function checkInvariants(state: ExchangeState): InvariantReport {
  const problems: string[] = [];
  let total = 0;
  for (const a of Object.values(state.accounts)) {
    total += a.cashMicro + a.lockedMicro;
    if (a.id !== TREASURY_ID && a.cashMicro < 0) problems.push(`account ${a.id} has negative cash`);
    if (a.lockedMicro < 0) problems.push(`account ${a.id} has negative locked funds`);
  }
  for (const c of Object.values(state.collateralMicro)) total += c;
  if (total !== state.depositedMicro) problems.push(`money not conserved: total ${total} ≠ deposited ${state.depositedMicro}`);

  // Locked cash == sum of reservations on that account's live BUY orders.
  const reserved: Record<string, number> = {};
  const lockedShares: Record<string, number> = {};
  for (const o of Object.values(state.orders)) {
    if (o.status !== 'OPEN' && o.status !== 'PARTIAL') continue;
    if (o.side === 'BUY') reserved[o.accountId] = (reserved[o.accountId] ?? 0) + o.reservedMicro;
    else {
      const k = positionKey(o.accountId, o.marketId, o.outcome);
      lockedShares[k] = (lockedShares[k] ?? 0) + (o.shares - o.filledShares);
    }
  }
  for (const a of Object.values(state.accounts)) {
    if ((reserved[a.id] ?? 0) !== a.lockedMicro) problems.push(`account ${a.id} locked ${a.lockedMicro} ≠ reserved ${reserved[a.id] ?? 0}`);
  }

  // Per market: YES outstanding == NO outstanding == collateral / $1.
  const yes: Record<string, number> = {};
  const no: Record<string, number> = {};
  for (const [k, p] of Object.entries(state.positions)) {
    if (p.shares < 0 || p.lockedShares < 0) problems.push(`position ${k} negative shares`);
    if ((lockedShares[k] ?? 0) !== p.lockedShares) problems.push(`position ${k} locked ${p.lockedShares} ≠ resting sells ${lockedShares[k] ?? 0}`);
    const held = p.shares + p.lockedShares;
    if (p.outcome === 'YES') yes[p.marketId] = (yes[p.marketId] ?? 0) + held;
    else no[p.marketId] = (no[p.marketId] ?? 0) + held;
  }
  for (const [id, m] of Object.entries(state.markets)) {
    if (m.status === 'VOID' || m.status === 'RESOLVED') continue;
    const y = yes[id] ?? 0;
    const n = no[id] ?? 0;
    const c = state.collateralMicro[id] ?? 0;
    if (y !== n) problems.push(`market ${id}: YES ${y} ≠ NO ${n}`);
    if (c !== y * MICRO_PER_USDC) problems.push(`market ${id}: collateral ${c} ≠ $1 × ${y}`);
  }
  return { ok: problems.length === 0, problems, totalMicro: total };
}
