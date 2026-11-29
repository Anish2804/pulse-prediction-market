/**
 * Wire protocol between the UI and the exchange server.
 *
 * The server runs in a Web Worker, but the protocol is shaped exactly like a production
 * WebSocket API so the transport can be swapped for a real socket without touching the UI:
 *
 *   Client → Server   { t: 'rpc', id, method, params }      request/response
 *                     { t: 'sub', channel } / { t: 'unsub' } streaming subscriptions
 *   Server → Client   { t: 'res', id, ok, result | error }
 *                     { t: 'snap',  channel, seq, data }     full state, resets seq
 *                     { t: 'delta', channel, seq, data }     incremental change, seq + 1
 *
 * Clients MUST detect gaps (seq !== last + 1) and resubscribe to get a fresh snapshot.
 */

import type { EngineErrorCode } from '@/engine/errors';
import type { Micro, Cents } from '@/engine/money';
import type {
  Account,
  Activity,
  BookSnapshot,
  Candle,
  Market,
  MarketStatus,
  Order,
  Outcome,
  PlaceOrderInput,
  PlaceOrderResult,
  Position,
  PricePoint,
  Side,
  Trade,
} from '@/engine/types';
import type { Intensity, SpotPrice } from '@/sim/simulator';

export interface TickerEntry {
  marketId: string;
  /** Displayed YES probability in cents. */
  price: Cents;
  bid?: Cents;
  ask?: Cents;
  /** Change versus ~24h ago (or since open, for younger markets), in cents. */
  change: number;
  volumeMicro: Micro;
  status: MarketStatus;
  /** USDC resting within 5¢ of the best bid/ask (both sides): a simple liquidity measure. */
  depthMicro?: Micro;
  /** In-play score for LIVE markets. */
  live?: { homeScore: number; awayScore: number; minute: number };
  /** Monotonic counter so cards can flash on change. */
  v: number;
}

export interface MarketSummary {
  market: Market;
  ticker: TickerEntry;
  tradeCount: number;
  openInterestShares: number;
}

export interface PublicTrade {
  id: string;
  yesPrice: Cents;
  shares: number;
  takerOutcome: Outcome;
  takerSide: Side;
  ts: number;
  mine: boolean;
}

export interface PositionView extends Position {
  question: string;
  slug: string;
  marketStatus: MarketStatus;
  marketKind: Market['kind'];
  outcomeLabel: string;
  heldShares: number;
  /** Current mark in own-outcome cents. */
  markPrice: Cents;
  valueMicro: Micro;
  avgPriceCents: number; // fractional for display only
  unrealizedPnlMicro: Micro;
  bucket: 'ACTIVE' | 'CLOSED';
}

export interface PortfolioSnapshot {
  account: Account;
  positions: PositionView[];
  openOrders: Order[];
  orderHistory: Order[];
  activity: Activity[];
  totals: {
    positionsValueMicro: Micro;
    unrealizedPnlMicro: Micro;
    realizedPnlMicro: Micro;
    allTimePnlMicro: Micro;
    totalValueMicro: Micro;
  };
}

export interface AccountDelta {
  account?: Account;
  orders?: Order[];
  positions?: PositionView[];
  activity?: Activity[];
  /** Fills of this account's RESTING orders (maker fills), stated by the exchange. */
  makerFills?: MakerFill[];
}

export interface MakerFill {
  tradeId: string;
  orderId: string;
  marketId: string;
  outcome: Outcome;
  side: Side;
  /** Own-outcome price in cents. */
  price: Cents;
  shares: number;
  /** Order state after this fill. */
  filledShares: number;
  orderShares: number;
}

export interface BookLevelChange {
  side: 'BID' | 'ASK';
  price: Cents;
  /** 0 removes the level. */
  shares: number;
  orders: number;
}

export interface LeaderboardRow {
  rank: number;
  accountId: string;
  name: string;
  isBot: boolean;
  isYou: boolean;
  pnlMicro: Micro;
  volumeMicro: Micro;
}

export interface Session {
  token: string;
  address: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SignInChallenge {
  address: string;
  nonce: string;
  message: string;
  expiresAt: number;
}

export interface Receipt {
  tradeId: string;
  marketId: string;
  signature: string;
  address: string;
  memo: string;
  tradeHash: string;
  status: 'PENDING' | 'VERIFIED' | 'FAILED';
  slot?: number;
  blockTime?: number;
  error?: string;
  createdAt: number;
  verifiedAt?: number;
}

export interface FeedStatus {
  mode: 'connecting' | 'live' | 'simulated';
  prices: Partial<Record<'BTC' | 'ETH' | 'SOL', SpotPrice>>;
}

export interface ServerStats {
  tickMsAvg: number;
  eventsPerSec: number;
  messagesPerSec: number;
  openOrders: number;
  markets: number;
  tradesPerMin: number;
  intensity: Intensity;
  stateBytes: number;
  lastPersistMs: number;
}

export interface MarketDetail {
  summary: MarketSummary;
  /** Account's fee rates for this market, in basis points. */
  fees: { takerBps: number; makerBps: number };
}

export type CandleRange = '1H' | '6H' | '1D' | '1W' | 'ALL';

export interface RpcMethods {
  listMarkets: { params: void; result: MarketSummary[] };
  getMarket: { params: { idOrSlug: string }; result: MarketDetail };
  getHistory: { params: { marketId: string; range: CandleRange }; result: { points: PricePoint[]; candles: Candle[] } };
  placeOrder: { params: PlaceOrderInput; result: PlaceOrderResult };
  cancelOrder: { params: { orderId: string }; result: Order };
  replaceOrder: { params: { orderId: string; clientOrderId: string; price?: number; shares?: number }; result: { cancelled: Order; placed: PlaceOrderResult } };
  cancelAll: { params: { marketId?: string }; result: { cancelled: number } };
  getPortfolio: { params: void; result: PortfolioSnapshot };
  deposit: { params: { amountMicro: Micro }; result: Account };
  leaderboard: { params: { by: 'pnl' | 'volume' }; result: LeaderboardRow[] };
  authNonce: { params: { address: string; origin: string }; result: SignInChallenge };
  authVerify: { params: { address: string; message: string; signature: number[] }; result: Session };
  authSession: { params: { token: string }; result: Session | null };
  authLogout: { params: { token: string }; result: { ok: true } };
  receiptPayload: { params: { tradeId: string }; result: { memo: string; tradeHash: string } };
  registerReceipt: { params: { token: string; tradeId: string; signature: string }; result: Receipt };
  listReceipts: { params: void; result: Receipt[] };
  setIntensity: { params: { intensity: Intensity }; result: { intensity: Intensity } };
  forceResolve: { params: { marketId: string; outcome: Outcome | 'VOID' }; result: { ok: true } };
  resetDemo: { params: void; result: { ok: true } };
  stats: { params: void; result: ServerStats };
}
export type RpcMethod = keyof RpcMethods;

export type Channel = 'ticker' | 'account' | 'feed' | `book:${string}` | `trades:${string}`;

export interface ChannelData {
  ticker: { snap: Record<string, TickerEntry>; delta: Record<string, TickerEntry> };
  /** `null` snapshot = this connection is not signed in (server mode). */
  account: { snap: PortfolioSnapshot | null; delta: AccountDelta };
  feed: { snap: FeedStatus; delta: FeedStatus };
  book: { snap: BookSnapshot; delta: BookLevelChange[] };
  trades: { snap: PublicTrade[]; delta: PublicTrade[] };
}

export type ChannelKind<C extends Channel> = C extends `book:${string}` ? 'book' : C extends `trades:${string}` ? 'trades' : C;

export type ClientMessage =
  | { t: 'rpc'; id: number; method: RpcMethod; params: unknown }
  | { t: 'sub'; channel: Channel }
  | { t: 'unsub'; channel: Channel }
  /** Server mode: bind this connection to a signed-in session. */
  | { t: 'auth'; token: string }
  /** Application heartbeat; the server answers with `pong`. */
  | { t: 'ping'; ts: number };

export interface RpcError {
  code: EngineErrorCode | 'TIMEOUT' | 'DISCONNECTED' | 'BAD_REQUEST';
  message: string;
}

export type ServerMessage =
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: RpcError }
  | { t: 'snap'; channel: Channel; seq: number; data: unknown }
  | { t: 'delta'; channel: Channel; seq: number; data: unknown }
  | { t: 'ready'; serverTime: number; restored: boolean; mode?: 'demo' | 'server' }
  | { t: 'pong'; ts: number }
  /** Result of an `auth` message: the account this connection now trades as (null = signed out). */
  | { t: 'authed'; accountId: string | null };

export function channelKind(c: Channel): 'ticker' | 'account' | 'feed' | 'book' | 'trades' {
  if (c.startsWith('book:')) return 'book';
  if (c.startsWith('trades:')) return 'trades';
  return c as 'ticker' | 'account' | 'feed';
}

export function publicTrade(t: Trade, me: string): PublicTrade {
  return {
    id: t.id,
    yesPrice: t.yesPrice,
    shares: t.shares,
    takerOutcome: t.takerOutcome,
    takerSide: t.takerSide,
    ts: t.ts,
    mine: t.makerAccountId === me || t.takerAccountId === me,
  };
}
