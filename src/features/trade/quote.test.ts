import { describe, expect, it } from 'vitest';
import { Exchange } from '@/engine/exchange';
import { FEE_SCHEDULE } from '@/engine/fees';
import { quoteOrder } from './quote';
import { NOW, makeMarket } from '@/test/fixtures';

const crypto = FEE_SCHEDULE.Crypto;
const book = {
  bids: [
    { price: 48, shares: 50, orders: 1 },
    { price: 46, shares: 100, orders: 2 },
  ],
  asks: [
    { price: 52, shares: 20, orders: 1 },
    { price: 55, shares: 100, orders: 1 },
  ],
};

describe('quoteOrder', () => {
  it('walks multiple levels for a market BUY and reports average and worst price', () => {
    const q = quoteOrder({ ...book, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 20_000_000, takerBps: crypto.takerBps, makerBps: crypto.makerBps });
    expect(q.fillShares).toBeGreaterThan(20);
    expect(q.worstPrice).toBe(55);
    expect(q.avgPrice!).toBeGreaterThan(52);
    expect(q.totalMicro).toBeLessThanOrEqual(20_000_000);
    expect(q.errors).toEqual([]);
  });

  it('prices NO from the YES bid side (BUY NO @ 100 − bid)', () => {
    const q = quoteOrder({ ...book, outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 52, shares: 10, takerBps: 800, makerBps: 500 });
    expect(q.fillShares).toBe(10);
    expect(q.avgPrice).toBe(52);
  });

  it('splits a limit order into immediate fill + resting remainder', () => {
    const q = quoteOrder({ ...book, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 53, shares: 60, takerBps: 800, makerBps: 500 });
    expect(q.fillShares).toBe(20);
    expect(q.restShares).toBe(40);
  });

  it('flags the $4 minimum, $50 maximum and insufficient balance', () => {
    expect(quoteOrder({ ...book, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 2_000_000, takerBps: 800, makerBps: 500 }).errors).toContain('Minimum order is $4.');
    expect(quoteOrder({ ...book, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 100, takerBps: 800, makerBps: 500 }).errors).toContain('Maximum order is $50.');
    expect(quoteOrder({ ...book, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 10_000_000, cashMicro: 1_000_000, takerBps: 800, makerBps: 500 }).errors).toContain('Insufficient USDC balance.');
  });

  it('matches what the engine actually charges for the same market BUY', () => {
    const ex = new Exchange();
    ex.addMarket(makeMarket('m', 'Crypto'));
    ex.createAccount('mm', 'mm', 1_000_000_000, { isBot: true, now: NOW });
    ex.createAccount('u', 'u', 1_000_000_000, { now: NOW });
    ex.placeOrder('mm', { clientOrderId: 'a', marketId: 'm', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 48, shares: 20 }, NOW); // ask 52
    ex.placeOrder('mm', { clientOrderId: 'b', marketId: 'm', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 45, shares: 100 }, NOW); // ask 55
    const snap = ex.bookSnapshot('m');
    const q = quoteOrder({ bids: snap.bids, asks: snap.asks, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 25_000_000, takerBps: 800, makerBps: 500 });
    const before = ex.getAccount('u').cashMicro;
    const r = ex.placeOrder('u', { clientOrderId: 'c', marketId: 'm', outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 25_000_000 }, NOW);
    expect(r.order.filledShares).toBe(q.fillShares);
    expect(before - ex.getAccount('u').cashMicro).toBe(q.totalMicro);
  });
});
