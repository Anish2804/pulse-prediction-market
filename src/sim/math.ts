/** Small, dependency-free numeric helpers for the simulation (never used for money). */

/** Seeded PRNG (mulberry32): deterministic sequences make simulations reproducible in tests. */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rng: () => number): number {
  // Box–Muller transform
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 approximation, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * y);
}

export const logit = (p: number) => Math.log(p / (1 - p));
export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/**
 * Probability that an asset finishes ABOVE its strike, assuming log-normal moves with zero drift.
 *   P(up) = Φ( ln(S/K) / (σ √τ) )
 * σ is volatility per √second; τ is seconds remaining.
 */
export function probAbove(spot: number, strike: number, sigmaPerSqrtSec: number, secondsLeft: number): number {
  if (secondsLeft <= 0) return spot > strike ? 1 : 0;
  const sd = sigmaPerSqrtSec * Math.sqrt(secondsLeft);
  return normCdf(Math.log(spot / strike) / sd);
}

/** Annualised volatility → per-√second. */
export const perSqrtSecond = (annualVol: number) => annualVol / Math.sqrt(365 * 24 * 3600);

export function poissonPmf(k: number, lambda: number): number {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}

/**
 * In-play football win probability from a Poisson goal model.
 * Given the current score and expected remaining goals for each side, sum over final scores.
 */
export function matchProbabilities(homeScore: number, awayScore: number, homeRate: number, awayRate: number) {
  let home = 0;
  let draw = 0;
  let overTotals = 0; // P(total goals > 2.5)
  for (let h = 0; h <= 10; h++) {
    const ph = poissonPmf(h, homeRate);
    for (let a = 0; a <= 10; a++) {
      const p = ph * poissonPmf(a, awayRate);
      const H = homeScore + h;
      const A = awayScore + a;
      if (H > A) home += p;
      else if (H === A) draw += p;
      if (H + A >= 3) overTotals += p;
    }
  }
  return { home, draw, away: Math.max(0, 1 - home - draw), over25: overTotals };
}

export const toCents = (p: number) => clamp(Math.round(p * 100), 1, 99);
