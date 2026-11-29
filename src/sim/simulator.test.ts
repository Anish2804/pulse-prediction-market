import { describe, expect, it } from 'vitest';
import { Exchange } from '@/engine/exchange';
import { Simulator, createSimState, type Asset, type SpotPrice } from './simulator';

function feed() {
  const prices: Partial<Record<Asset, SpotPrice>> = {};
  return { prices, get: (a: Asset) => prices[a] };
}

describe('Simulator and the price feed', () => {
  it('does not create crypto markets or Up/Down rounds until a real price exists', () => {
    const f = feed();
    const now = Date.UTC(2026, 10, 29, 12, 1, 0);
    const ex = new Exchange();
    const sim = new Simulator(ex, createSimState(now), f, 1);
    sim.bootstrap(now);
    const crypto = () => Object.values(ex.state.markets).filter((m) => m.category === 'Crypto');
    expect(crypto()).toEqual([]);
    expect(Object.values(ex.state.markets).length).toBeGreaterThan(5); // non-crypto markets still open
    f.prices.BTC = { usdCents: 6_000_000, ts: now, source: 'live' };
    f.prices.ETH = { usdCents: 250_000, ts: now, source: 'live' };
    f.prices.SOL = { usdCents: 15_000, ts: now, source: 'live' };
    sim.tick(now + 250, 250);
    const round = crypto().find((m) => m.kind === 'UPDOWN' && m.updown?.asset === 'BTC');
    expect(round?.updown?.strikeUsdCents).toBe(6_000_000);
    expect(crypto().find((m) => m.id === 'btc-above')?.question).toContain('$61,000');
  });

  it('voids crypto markets immediately when the price source switches', () => {
    const f = feed();
    const now = Date.UTC(2026, 10, 29, 12, 1, 0);
    for (const [a, c] of [['BTC', 6_000_000], ['ETH', 250_000], ['SOL', 15_000]] as const) f.prices[a] = { usdCents: c, ts: now, source: 'simulated' };
    const ex = new Exchange();
    const sim = new Simulator(ex, createSimState(now), f, 1);
    sim.bootstrap(now);
    f.prices.BTC = { usdCents: 5_900_000, ts: now + 250, source: 'live' };
    sim.tick(now + 250, 250);
    const btc = Object.values(ex.state.markets).filter((m) => m.updown?.asset === 'BTC' || m.id.startsWith('btc-above'));
    expect(btc.find((m) => m.id === 'btc-above')?.status).toBe('VOID');
    expect(btc.find((m) => m.kind === 'UPDOWN')?.status).toBe('VOID');
    expect(btc.find((m) => m.id === 'btc-above-2')?.status).toBe('OPEN'); // replacement on the live source
    expect(ex.state.markets['eth-above']?.status).toBe('OPEN'); // ETH unaffected
  });

  it('liquidity-only mode: makers quote but no bot ever takes liquidity', () => {
    const f = feed();
    const now = Date.UTC(2026, 10, 29, 12, 1, 0);
    for (const [a, c] of [['BTC', 6_000_000], ['ETH', 250_000], ['SOL', 15_000]] as const) f.prices[a] = { usdCents: c, ts: now, source: 'simulated' };
    const ex = new Exchange();
    const sim = new Simulator(ex, createSimState(now), f, 1);
    sim.takers = false;
    sim.intensity = 'stress';
    sim.bootstrap(now);
    for (let i = 1; i <= 120; i++) sim.tick(now + i * 250, 250);
    const trades = Object.values(ex.state.trades).flat();
    expect(trades.filter((t) => t.takerAccountId.startsWith('tk-'))).toEqual([]);
    expect(Object.values(ex.state.orders).some((o) => o.accountId.startsWith('mm-') && o.status === 'OPEN')).toBe(true);
  });
});
