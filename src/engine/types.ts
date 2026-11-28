import type { Cents, Micro } from './money';
import type { FeeCategory, LiquidityRole } from './fees';

export type Outcome = 'YES' | 'NO';
export type Side = 'BUY' | 'SELL';
export type OrderType = 'LIMIT' | 'MARKET';

/** Which side of the single YES-priced book an order rests on. */
export type BookSide = 'BID' | 'ASK';

export type OrderStatus =
  | 'OPEN' // resting, nothing filled yet
  | 'PARTIAL' // resting, some shares filled
  | 'FILLED' // fully filled
  | 'CANCELLED' // cancelled by user, by IOC remainder, by self-trade prevention, or by market close
  | 'REJECTED'; // failed validation, never touched the book

export type CancelReason = 'USER' | 'IOC_REMAINDER' | 'SELF_TRADE' | 'MARKET_CLOSED';

/** Display categories, matching the categories YeNo shows publicly. */
export const DISPLAY_CATEGORIES = [
  'Crypto',
  'Football',
  'Cricket',
  'Politics',
  'Stocks',
  'Weather',
  'Culture',
] as const;
export type DisplayCategory = (typeof DISPLAY_CATEGORIES)[number];

export const FEE_CATEGORY_FOR: Record<DisplayCategory, FeeCategory> = {
  Crypto: 'Crypto',
  Football: 'Sports',
  Cricket: 'Sports',
  Politics: 'Politics',
  Stocks: 'Finance',
  Weather: 'Weather',
  Culture: 'Culture',
};

export type MarketStatus = 'OPEN' | 'CLOSED' | 'RESOLVED' | 'VOID';
export type MarketKind = 'EVENT' | 'LIVE' | 'UPDOWN';

export interface UpDownMeta {
  asset: 'BTC' | 'ETH';
  /** Reference price at round open, in integer cents of USD (e.g. 9_712_345 = $97,123.45). */
  strikeUsdCents: number;
  roundStart: number;
  roundEnd: number;
  /** Settlement price at round end, once known. */
  settleUsdCents?: number;
}

export interface LiveMatchMeta {
  home: string;
  away: string;
  homeScore: number;
  awayScore: number;
  /** Simulated match minute, 0..90. */
  minute: number;
  kickoff: number;
  /** Simulated match length in real milliseconds (a 90-minute match compressed). */
  durationMs: number;
}

export interface Resolution {
  /** Where the outcome comes from. For PULSE these are always labelled simulated sources. */
  source: string;
  rules: string;
  /** What happens on a tie / data outage. */
  edgeCases: string;
}

export interface Market {
  id: string;
  slug: string;
  question: string;
  description: string;
  category: DisplayCategory;
  kind: MarketKind;
  status: MarketStatus;
  createdAt: number;
  closesAt: number;
  resolution: Resolution;
  outcome?: Outcome;
  resolvedAt?: number;
  voidReason?: string;
  /** Short labels for the two outcomes, e.g. "Up"/"Down" or "Yes"/"No". */
  yesLabel: string;
  noLabel: string;
  tags: string[];
  updown?: UpDownMeta;
  live?: LiveMatchMeta;
}

export interface Order {
  id: string;
  clientOrderId: string;
  accountId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  type: OrderType;
  /** Limit price in the order's own outcome terms (NO orders are priced in NO cents). */
  price: Cents;
  /** Requested shares. For MARKET BUY by amount, this is the max shares the budget can buy. */
  shares: number;
  filledShares: number;
  /** Market BUY only: dollar budget including fees. */
  budgetMicro?: Micro;
  spentMicro: Micro;
  /** Funds (BUY) still reserved for the unfilled part. */
  reservedMicro: Micro;
  status: OrderStatus;
  cancelReason?: CancelReason;
  rejectReason?: string;
  createdAt: number;
  updatedAt: number;
  /** Arrival sequence; the tie-breaker for time priority. */
  seq: number;
}

export interface Trade {
  id: string;
  marketId: string;
  /** Execution price in YES cents. NO side traded at 100 - yesPrice. */
  yesPrice: Cents;
  shares: number;
  /** The aggressor's perspective, for the tape. */
  takerOutcome: Outcome;
  takerSide: Side;
  kind: 'MINT' | 'BURN' | 'TRANSFER_YES' | 'TRANSFER_NO';
  makerOrderId: string;
  takerOrderId: string;
  makerAccountId: string;
  takerAccountId: string;
  makerFeeMicro: Micro;
  takerFeeMicro: Micro;
  ts: number;
}

/** One account's holding of one outcome in one market. */
export interface Position {
  accountId: string;
  marketId: string;
  outcome: Outcome;
  /** Shares owned and not reserved by a resting SELL. */
  shares: number;
  /** Shares reserved by resting SELL orders. */
  lockedShares: number;
  /** Cost basis of all currently held shares (shares + lockedShares), excluding fees. */
  costMicro: Micro;
  realizedPnlMicro: Micro;
  feesPaidMicro: Micro;
  /** Total shares ever bought; used to show closed positions. */
  boughtShares: number;
  openedAt: number;
  updatedAt: number;
  settled?: { outcome: Outcome | 'VOID'; payoutMicro: Micro; ts: number };
}

export interface Account {
  id: string;
  name: string;
  isBot: boolean;
  /** Spendable USDC. */
  cashMicro: Micro;
  /** USDC reserved by resting BUY orders. */
  lockedMicro: Micro;
  /** Promotional credit, shown separately the way YeNo's portfolio shows it. Not spendable in PULSE. */
  promoMicro: Micro;
  createdAt: number;
  /** Total traded notional, for the leaderboard. */
  volumeMicro: Micro;
}

export type ActivityKind =
  | 'ORDER_PLACED'
  | 'ORDER_FILLED'
  | 'ORDER_PARTIAL'
  | 'ORDER_CANCELLED'
  | 'ORDER_REJECTED'
  | 'SETTLED_WIN'
  | 'SETTLED_LOSS'
  | 'VOID_REFUND'
  | 'DEPOSIT'
  | 'RECEIPT_RECORDED';

export interface Activity {
  id: string;
  accountId: string;
  marketId?: string;
  kind: ActivityKind;
  ts: number;
  text: string;
  amountMicro?: Micro;
  orderId?: string;
  tradeId?: string;
}

export interface BookLevel {
  price: Cents;
  shares: number;
  orders: number;
}

export interface BookSnapshot {
  marketId: string;
  /** Sorted best-first: bids high→low, asks low→high. Prices in YES cents. */
  bids: BookLevel[];
  asks: BookLevel[];
}

export interface Fill {
  tradeId: string;
  shares: number;
  /** In the order's own outcome terms. */
  price: Cents;
  feeMicro: Micro;
  role: LiquidityRole;
}

export interface PlaceOrderInput {
  clientOrderId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  type: OrderType;
  /** LIMIT: required. MARKET: optional worst acceptable price (slippage guard). */
  price?: Cents;
  /** LIMIT BUY/SELL and MARKET SELL. */
  shares?: number;
  /** MARKET BUY: dollar amount including fees. */
  amountMicro?: Micro;
}

export interface PlaceOrderResult {
  order: Order;
  fills: Fill[];
  /** True when this clientOrderId was seen before and the original result is returned. */
  duplicate: boolean;
}

export interface Candle {
  time: number; // unix seconds, bucket start
  open: Cents;
  high: Cents;
  low: Cents;
  close: Cents;
  volume: number;
}

export interface PricePoint {
  t: number; // ms
  yes: Cents;
}
