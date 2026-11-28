import { tradeFee } from '@/engine/fees';
import { MICRO_PER_CENT, MICRO_PER_USDC, type Cents, type Micro } from '@/engine/money';
import type { BookLevel, Outcome, Side } from '@/engine/types';
import { MAX_ORDER_MICRO, MIN_ORDER_MICRO } from '@/engine/exchange';

/**
 * Pre-trade estimate computed on the client from the live book, using the SAME rules as the
 * engine (execution at resting prices, fee = shares × rate × p × (1 − p) rounded up, market BUY
 * budget includes fees). The engine is still the source of truth: this is a preview.
 */

export interface QuoteInput {
  bids: BookLevel[]; // YES-priced, best first
  asks: BookLevel[];
  outcome: Outcome;
  side: Side;
  type: 'MARKET' | 'LIMIT';
  /** LIMIT price, or MARKET slippage guard, in own-outcome cents. */
  price?: Cents | undefined;
  shares?: number | undefined;
  amountMicro?: Micro | undefined;
  takerBps: number;
  makerBps: number;
  /** Shares the user owns (for SELL validation). */
  available?: number;
  /** Spendable USDC. */
  cashMicro?: Micro;
}

export interface Quote {
  /** Shares that execute immediately. */
  fillShares: number;
  /** Shares that will rest on the book (LIMIT only). */
  restShares: number;
  avgPrice: number | undefined; // own cents, fractional
  worstPrice: Cents | undefined;
  grossMicro: Micro; // shares × price of the immediate part
  feeMicro: Micro; // immediate taker fees + worst-case maker fees on the resting part
  /** BUY: total you pay (incl. resting part reservation). SELL: net you receive for the immediate part. */
  totalMicro: Micro;
  /** BUY: $1 × all shares if they win. */
  maxPayoutMicro: Micro;
  profitIfWinMicro: Micro;
  /** Own-outcome best price before the trade, for price impact. */
  bestPrice: Cents | undefined;
  priceImpact: number; // cents between best and average
  errors: string[];
}

/** Levels the order would trade against, expressed in its own outcome's price. */
export function opposingLevels(bids: BookLevel[], asks: BookLevel[], outcome: Outcome, side: Side): { price: Cents; shares: number }[] {
  // BUY YES / SELL NO take from asks; BUY NO / SELL YES take from bids.
  const takeAsks = (outcome === 'YES') === (side === 'BUY');
  const levels = takeAsks ? asks : bids;
  return levels.map((l) => ({ price: outcome === 'YES' ? l.price : 100 - l.price, shares: l.shares }));
}

export function quoteOrder(q: QuoteInput): Quote {
  const errors: string[] = [];
  const levels = opposingLevels(q.bids, q.asks, q.outcome, q.side);
  const isBuy = q.side === 'BUY';
  const crosses = (p: Cents) => (q.price === undefined ? true : isBuy ? p <= q.price : p >= q.price);

  let fill = 0;
  let gross = 0;
  let fee = 0;
  let worst: Cents | undefined;
  const target = q.type === 'MARKET' && isBuy ? Number.POSITIVE_INFINITY : (q.shares ?? 0);
  const budget = q.type === 'MARKET' && isBuy ? (q.amountMicro ?? 0) : Number.POSITIVE_INFINITY;

  for (const lvl of levels) {
    if (fill >= target || !crosses(lvl.price)) break;
    let take = Math.min(lvl.shares, target - fill);
    if (budget !== Number.POSITIVE_INFINITY) {
      const perShare = lvl.price * MICRO_PER_CENT + tradeFee(1, lvl.price, q.takerBps);
      take = Math.min(take, Math.floor((budget - gross - fee) / perShare));
      if (take <= 0) break;
    }
    gross += take * lvl.price * MICRO_PER_CENT;
    fee += tradeFee(take, lvl.price, q.takerBps);
    fill += take;
    worst = lvl.price;
  }

  const rest = q.type === 'LIMIT' ? Math.max(0, (q.shares ?? 0) - fill) : 0;
  let restCost = 0;
  if (rest > 0 && q.price !== undefined) {
    restCost = rest * q.price * MICRO_PER_CENT;
    if (isBuy) fee += tradeFee(rest, q.price, Math.max(q.makerBps, q.takerBps));
  }

  const avg = fill > 0 ? gross / fill / MICRO_PER_CENT : undefined;
  const best = levels[0]?.price;
  const totalShares = fill + rest;
  const total = isBuy ? gross + restCost + fee : gross - fee;
  const maxPayout = isBuy ? totalShares * MICRO_PER_USDC : 0;

  // Validation mirrors the engine so the button is disabled before a doomed request is sent.
  if (q.type === 'LIMIT') {
    if (q.price === undefined || !Number.isInteger(q.price) || q.price < 1 || q.price > 99) errors.push('Enter a price between 1¢ and 99¢.');
    if (!q.shares || !Number.isInteger(q.shares) || q.shares <= 0) errors.push('Enter a whole number of shares.');
  }
  if (q.type === 'MARKET' && isBuy) {
    if (!q.amountMicro || q.amountMicro <= 0) errors.push('Enter an amount.');
    else if (fill === 0) errors.push(levels.length ? 'Price moved beyond your limit.' : 'No liquidity right now. Try a limit order.');
  }
  if (q.type === 'MARKET' && !isBuy) {
    if (!q.shares || q.shares <= 0) errors.push('Enter shares to sell.');
    else if (fill === 0) errors.push('No buyers right now. Try a limit order.');
  }
  if (isBuy) {
    const notional = q.type === 'MARKET' ? (q.amountMicro ?? 0) : (q.shares ?? 0) * (q.price ?? 0) * MICRO_PER_CENT;
    if (notional > 0 && notional < MIN_ORDER_MICRO) errors.push('Minimum order is $4.');
    if (notional > MAX_ORDER_MICRO) errors.push('Maximum order is $50.');
    if (q.cashMicro !== undefined && total > q.cashMicro) errors.push('Insufficient USDC balance.');
  } else {
    if (q.available !== undefined && (q.shares ?? 0) > q.available) errors.push(`You have ${q.available} shares to sell.`);
    const ref = q.type === 'LIMIT' ? (q.price ?? 0) : (avg ?? best ?? 0);
    const notional = (q.shares ?? 0) * ref * MICRO_PER_CENT;
    if (notional > MAX_ORDER_MICRO) errors.push('Maximum order is $50. Sell in parts.');
    if (notional > 0 && notional < MIN_ORDER_MICRO && q.shares !== q.available) errors.push('Minimum order is $4 (or sell all).');
  }

  return {
    fillShares: fill,
    restShares: rest,
    avgPrice: avg,
    worstPrice: worst,
    grossMicro: gross,
    feeMicro: fee,
    totalMicro: total,
    maxPayoutMicro: maxPayout,
    profitIfWinMicro: isBuy ? maxPayout - total : 0,
    bestPrice: best,
    priceImpact: avg !== undefined && best !== undefined ? Math.abs(avg - best) : 0,
    errors: [...new Set(errors)],
  };
}
