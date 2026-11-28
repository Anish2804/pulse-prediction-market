import { ceilDiv, type Cents, type Micro } from './money';

/**
 * Fee model.
 *
 * Formula and rates are taken from YeNo's public terms page (yeno.market/terms):
 *   fee = shares × feeRate × price × (1 − price), applied at match time.
 * Rates are stored in basis points (1 bp = 0.01%), e.g. 0.08 → 800 bp.
 *
 * In integer units with price in cents (p = c / 100):
 *   fee_usdc  = shares × (bps / 10_000) × (c / 100) × ((100 − c) / 100)
 *   fee_micro = shares × bps × c × (100 − c) / 100
 * We round UP to the next micro-USDC so the exchange never under-collects.
 *
 * Note: the p × (1 − p) term makes fees largest at 50¢ and tiny near 1¢ / 99¢,
 * which is the same shape used by other order-book prediction markets.
 */

export const CATEGORIES = [
  'Crypto',
  'Sports',
  'Finance',
  'Politics',
  'Economics',
  'Culture',
  'Weather',
  'Tech',
  'Geopolitics',
  'Other',
] as const;
export type FeeCategory = (typeof CATEGORIES)[number];

export interface FeeRate {
  takerBps: number;
  makerBps: number;
}

export const FEE_SCHEDULE: Record<FeeCategory, FeeRate> = {
  Crypto: { takerBps: 800, makerBps: 500 },
  Sports: { takerBps: 600, makerBps: 500 },
  Finance: { takerBps: 500, makerBps: 500 },
  Politics: { takerBps: 500, makerBps: 500 },
  Economics: { takerBps: 600, makerBps: 500 },
  Culture: { takerBps: 600, makerBps: 500 },
  Weather: { takerBps: 600, makerBps: 500 },
  Tech: { takerBps: 500, makerBps: 500 },
  Geopolitics: { takerBps: 100, makerBps: 500 },
  Other: { takerBps: 600, makerBps: 500 },
};

export type LiquidityRole = 'MAKER' | 'TAKER';

export function rateFor(category: FeeCategory, role: LiquidityRole): number {
  const r = FEE_SCHEDULE[category];
  return role === 'MAKER' ? r.makerBps : r.takerBps;
}

/** Fee for a fill of `shares` at `price` (in the payer's own outcome terms). */
export function tradeFee(shares: number, price: Cents, bps: number): Micro {
  return ceilDiv(shares * bps * price * (100 - price), 100);
}

/**
 * Worst-case fee per share used when reserving funds for a resting BUY.
 * An order can end up as maker OR taker, so we reserve at the higher of the two rates.
 */
export function reserveFeePerShare(price: Cents, category: FeeCategory): Micro {
  const r = FEE_SCHEDULE[category];
  return tradeFee(1, price, Math.max(r.makerBps, r.takerBps));
}
