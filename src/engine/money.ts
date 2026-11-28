/**
 * Money and price units.
 *
 * Every amount in the engine is an integer. Floats never touch balances.
 *
 *  - Prices are whole cents from 1 to 99 (a YES price of 56 means $0.56, ~56% implied probability).
 *    A winning share pays 100 cents ($1.00), a losing share pays 0.
 *  - USDC amounts are "micro" units: 1 USDC = 1_000_000 micro (USDC has 6 decimals on Solana).
 *  - Shares are whole numbers.
 *
 * Integer micro-USDC is safe in a JS number up to Number.MAX_SAFE_INTEGER (~9 billion USDC),
 * which is far above anything this simulation can reach; assertSafe() guards the boundary anyway.
 */

export type Cents = number;
export type Micro = number;

export const MICRO_PER_USDC = 1_000_000;
export const MICRO_PER_CENT = 10_000;
export const PAYOUT_CENTS = 100;
export const MIN_PRICE: Cents = 1;
export const MAX_PRICE: Cents = 99;

export function assertSafe(n: number, label: string): number {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} must be a safe integer, got ${n}`);
  return n;
}

export function isValidPrice(p: number): p is Cents {
  return Number.isInteger(p) && p >= MIN_PRICE && p <= MAX_PRICE;
}

/** Notional value of `shares` at `price` cents, in micro-USDC. */
export function notional(shares: number, price: Cents): Micro {
  return assertSafe(shares * price * MICRO_PER_CENT, 'notional');
}

export function usdcToMicro(usdc: number): Micro {
  return Math.round(usdc * MICRO_PER_USDC);
}

export function ceilDiv(a: number, b: number): number {
  return Math.floor((a + b - 1) / b);
}

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Display formatting only. Converts once, at the edge of the UI. */
export function formatUsd(micro: Micro, opts: { sign?: boolean } = {}): string {
  const value = micro / MICRO_PER_USDC;
  const text = usdFormatter.format(Math.abs(value) < 0.005 ? 0 : value);
  if (opts.sign && micro > 0) return `+${text}`;
  return text;
}

export function formatCents(price: Cents): string {
  return `${price}¢`;
}

export function formatProbability(price: Cents): string {
  return `${price}%`;
}
