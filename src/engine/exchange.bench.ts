import { expect, test } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Exchange, checkInvariants } from './exchange';
import { createRng } from '@/sim/math';
import { NOW, makeMarket } from '@/test/fixtures';

/**
 * Matching-engine throughput, measured with performance.now(). Run with `npm run bench`.
 * Each round submits 5,000 random orders (70% limit, 30% market BUY) from 8 accounts into one
 * book; we report orders/second and the median per-order latency across rounds.
 */
function round(seed: number, n: number) {
  const ex = new Exchange();
  ex.addMarket(makeMarket('m', 'Crypto'));
  for (let i = 0; i < 8; i++) ex.createAccount(`a${i}`, `a${i}`, 1_000_000_000_000, { isBot: true, now: NOW });
  const rng = createRng(seed);
  let fills = 0;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const who = `a${Math.floor(rng() * 8)}`;
    const outcome = rng() < 0.5 ? 'YES' : 'NO';
    try {
      const r =
        rng() < 0.7
          ? ex.placeOrder(who, { clientOrderId: `c${i}`, marketId: 'm', outcome, side: 'BUY', type: 'LIMIT', price: 30 + Math.floor(rng() * 40), shares: 10 + Math.floor(rng() * 90) }, NOW + i)
          : ex.placeOrder(who, { clientOrderId: `c${i}`, marketId: 'm', outcome, side: 'BUY', type: 'MARKET', amountMicro: 20_000_000 }, NOW + i);
      fills += r.fills.length;
    } catch {
      /* expected rejections (no liquidity) */
    }
    ex.drainEvents();
  }
  const ms = performance.now() - t0;
  return { ms, fills, ex };
}

test('engine throughput', () => {
  const N = 5000;
  round(0, 1000); // warm up the JIT
  const runs = Array.from({ length: 7 }, (_, i) => round(i + 1, N));
  const sorted = runs.map((r) => r.ms).sort((a, b) => a - b);
  const median = sorted[3]!;
  const result = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    ordersPerRound: N,
    rounds: runs.length,
    medianRoundMs: Math.round(median * 10) / 10,
    ordersPerSecond: Math.round((N / median) * 1000),
    medianMicrosPerOrder: Math.round((median / N) * 1000 * 10) / 10,
    fillsPerRound: Math.round(runs.reduce((s, r) => s + r.fills, 0) / runs.length),
  };
  for (const r of runs) expect(checkInvariants(r.ex.state).problems).toEqual([]);
  console.log(JSON.stringify(result, null, 2));
  mkdirSync('docs/measurements', { recursive: true });
  writeFileSync('docs/measurements/engine-throughput.json', JSON.stringify(result, null, 2));
}, 120_000);
