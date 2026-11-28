import { describe, expect, it } from 'vitest';
import { checkInvariants, TREASURY_ID } from './exchange';
import { tradeFee } from './fees';
import { EngineError } from './errors';
import { NOW, cid, setup } from '@/test/fixtures';

const cash = (ex: ReturnType<typeof setup>, id: string) => ex.getAccount(id).cashMicro;

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(EngineError);
    expect((e as EngineError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe('fees', () => {
  it('follows shares × rate × p × (1 − p), rounded up to the micro-USDC', () => {
    // 100 shares @ 50¢, 8% taker: 100 × 0.08 × 0.5 × 0.5 = $2.00
    expect(tradeFee(100, 50, 800)).toBe(2_000_000);
    // 10 shares @ 90¢, 5%: 10 × 0.05 × 0.9 × 0.1 = $0.045
    expect(tradeFee(10, 90, 500)).toBe(45_000);
    // fee is symmetric around 50¢
    expect(tradeFee(7, 30, 600)).toBe(tradeFee(7, 70, 600));
  });
});

describe('order book: resting and matching', () => {
  it('rests a limit order that does not cross', () => {
    const ex = setup();
    const r = ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW);
    expect(r.order.status).toBe('OPEN');
    expect(r.fills).toHaveLength(0);
    expect(ex.bookSnapshot('m1').bids).toEqual([{ price: 40, shares: 20, orders: 1 }]);
    // $8.00 notional + worst-case fee (8% × .4 × .6 = 1.92¢/share → 19_200 micro × 20)
    expect(ex.getAccount('alice').lockedMicro).toBe(8_000_000 + 20 * 19_200);
    expect(checkInvariants(ex.state).ok).toBe(true);
  });

  it('BUY YES × BUY NO mints a pair and locks exactly $1 of collateral per share', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 10 }, NOW);
    // NO @ 40¢ is an ask at YES 60¢ → crosses.
    const r = ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 40, shares: 10 }, NOW);
    expect(r.order.status).toBe('FILLED');
    expect(r.fills[0]).toMatchObject({ shares: 10, price: 40, role: 'TAKER' });
    expect(ex.state.collateralMicro.m1).toBe(10_000_000);
    expect(ex.getPosition('alice', 'm1', 'YES')?.shares).toBe(10);
    expect(ex.getPosition('bob', 'm1', 'NO')?.shares).toBe(10);
    expect(ex.state.trades.m1![0]!.kind).toBe('MINT');
    const inv = checkInvariants(ex.state);
    expect(inv.problems).toEqual([]);
  });

  it('charges maker and taker fees at their own rates and outcome prices', () => {
    const ex = setup('Crypto'); // taker 8%, maker 5%
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 10 }, NOW);
    const before = { a: cash(ex, 'alice') + ex.getAccount('alice').lockedMicro, b: cash(ex, 'bob') };
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 40, shares: 10 }, NOW);
    const makerFee = tradeFee(10, 60, 500);
    const takerFee = tradeFee(10, 40, 800);
    expect(before.a - cash(ex, 'alice')).toBe(6_000_000 + makerFee);
    expect(before.b - cash(ex, 'bob')).toBe(4_000_000 + takerFee);
    expect(cash(ex, TREASURY_ID)).toBe(makerFee + takerFee);
  });

  it('executes at the resting price and gives the taker price improvement', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 45, shares: 10 }, NOW); // ask YES 55
    const r = ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 10 }, NOW);
    expect(r.fills[0]!.price).toBe(55);
    expect(ex.getAccount('bob').lockedMicro).toBe(0); // unused reservation released
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });

  it('honours price-time priority (better price first, then FIFO)', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 45, shares: 10 }, NOW); // ask 55
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 45, shares: 10 }, NOW + 1); // ask 55, later
    ex.placeOrder('carol', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 47, shares: 10 }, NOW + 2); // ask 53, better
    const r = ex.placeOrder('carol', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 55, shares: 12 }, NOW + 3);
    // carol's own ask at 53 is cancelled by self-trade prevention, then alice (earliest at 55) fills.
    expect(r.fills.map((f) => f.price)).toEqual([55, 55]);
    expect(ex.state.trades.m1!.map((t) => t.makerAccountId)).toEqual(['alice', 'bob']);
    expect(ex.bookSnapshot('m1').asks).toEqual([{ price: 55, shares: 8, orders: 1 }]);
  });

  it('partially fills, rests the remainder, and reports PARTIAL', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 8 }, NOW);
    const r = ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 20 }, NOW);
    expect(r.order.status).toBe('PARTIAL');
    expect(r.order.filledShares).toBe(8);
    expect(ex.bookSnapshot('m1').bids[0]).toEqual({ price: 50, shares: 12, orders: 1 });
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });

  it('SELL YES × SELL NO burns the pair and releases collateral', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    expect(ex.state.collateralMicro.m1).toBe(10_000_000);
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'LIMIT', price: 55, shares: 10 }, NOW); // ask 55
    const r = ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'SELL', type: 'LIMIT', price: 45, shares: 10 }, NOW); // bid 55
    expect(r.order.status).toBe('FILLED');
    expect(ex.state.trades.m1!.at(-1)!.kind).toBe('BURN');
    expect(ex.state.collateralMicro.m1).toBe(0);
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });

  it('computes average entry and realized P&L on a transfer sale', () => {
    const ex = setup('Politics'); // 5% / 5%
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 60, shares: 20 }, NOW);
    // carol bids 70 for YES; alice sells 10 into it.
    ex.placeOrder('carol', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 70, shares: 10 }, NOW);
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'MARKET', shares: 10 }, NOW);
    const pos = ex.getPosition('alice', 'm1', 'YES')!;
    expect(pos.shares).toBe(10);
    expect(pos.costMicro).toBe(4_000_000); // 10 left @ 40¢ average
    const buyFee = tradeFee(20, 40, 500);
    const sellFee = tradeFee(10, 70, 500);
    expect(pos.realizedPnlMicro).toBe(10 * 300_000 - buyFee - sellFee); // +30¢ × 10, minus fees
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });
});

describe('market orders', () => {
  it('BUY by dollar amount stops when the budget (incl. fees) runs out and never overspends', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 100 }, NOW); // ask YES 50
    const before = cash(ex, 'bob');
    const r = ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 10_000_000 }, NOW);
    expect(r.order.status).toBe('FILLED');
    const spent = before - cash(ex, 'bob');
    expect(spent).toBeLessThanOrEqual(10_000_000);
    expect(r.order.filledShares).toBe(19); // $0.50 + 2¢ fee per share → 19 shares
    expect(ex.getAccount('bob').lockedMicro).toBe(0);
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });

  it('rejects with NO_LIQUIDITY when nothing can be traded, leaving state untouched', () => {
    const ex = setup();
    const before = JSON.stringify(ex.state.accounts);
    expectCode(() => ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 5_000_000 }, NOW), 'NO_LIQUIDITY');
    expect(JSON.stringify(ex.state.accounts)).toBe(before);
  });

  it('rejects with PRICE_MOVED when liquidity is only beyond the slippage guard', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 30, shares: 50 }, NOW); // ask YES 70
    expectCode(
      () => ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 5_000_000, price: 65 }, NOW),
      'PRICE_MOVED',
    );
  });

  it('cancels the unfilled remainder of a market SELL (IOC) and returns shares', () => {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 20 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 20 }, NOW);
    ex.placeOrder('carol', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 48, shares: 10 }, NOW);
    const r = ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'MARKET', shares: 20 }, NOW);
    expect(r.order.status).toBe('CANCELLED');
    expect(r.order.cancelReason).toBe('IOC_REMAINDER');
    expect(r.order.filledShares).toBe(10);
    expect(ex.getPosition('alice', 'm1', 'YES')).toMatchObject({ shares: 10, lockedShares: 0 });
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });
});

describe('validation and safety', () => {
  it('enforces the $4 minimum and $50 maximum per order', () => {
    const ex = setup();
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 10, shares: 30 }, NOW), 'BELOW_MIN_ORDER');
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 100 }, NOW), 'ABOVE_MAX_ORDER');
  });

  it('rejects invalid prices and sizes', () => {
    const ex = setup();
    for (const price of [0, 100, 50.5, -1]) {
      expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price, shares: 10 }, NOW), 'INVALID_PRICE');
    }
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 1.5 }, NOW), 'INVALID_SIZE');
  });

  it('rejects orders the balance cannot cover (insufficient balance)', () => {
    const ex = setup();
    ex.createAccount('poor', 'poor', 5_000_000, { now: NOW });
    expectCode(() => ex.placeOrder('poor', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW), 'INSUFFICIENT_BALANCE');
  });

  it('cannot double-spend: reserved cash is unavailable to the next order', () => {
    const ex = setup();
    ex.createAccount('dave', 'dave', 12_000_000, { now: NOW });
    ex.placeOrder('dave', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 20 }, NOW); // reserves ~$10.48
    expectCode(() => ex.placeOrder('dave', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW), 'INSUFFICIENT_BALANCE');
  });

  it('cannot sell shares it does not have, or the same shares twice', () => {
    const ex = setup();
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'LIMIT', price: 50, shares: 10 }, NOW), 'INSUFFICIENT_SHARES');
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'LIMIT', price: 90, shares: 10 }, NOW);
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'SELL', type: 'LIMIT', price: 90, shares: 10 }, NOW), 'INSUFFICIENT_SHARES');
  });

  it('is idempotent: a duplicate clientOrderId returns the original order and changes nothing', () => {
    const ex = setup();
    const input = { clientOrderId: 'same-key', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 } as const;
    const first = ex.placeOrder('alice', input, NOW);
    const locked = ex.getAccount('alice').lockedMicro;
    const second = ex.placeOrder('alice', input, NOW);
    expect(second.duplicate).toBe(true);
    expect(second.order.id).toBe(first.order.id);
    expect(ex.getAccount('alice').lockedMicro).toBe(locked);
    expect(ex.bookSnapshot('m1').bids[0]!.orders).toBe(1);
  });

  it('rejects trading on a closed market', () => {
    const ex = setup();
    ex.closeMarket('m1', NOW);
    expectCode(() => ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW), 'MARKET_NOT_OPEN');
  });
});

describe('cancellation', () => {
  it('releases reserved cash in full', () => {
    const ex = setup();
    const before = cash(ex, 'alice');
    const { order } = ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW);
    ex.cancelOrder('alice', order.id, NOW);
    expect(cash(ex, 'alice')).toBe(before);
    expect(ex.bookSnapshot('m1').bids).toEqual([]);
  });

  it('handles the cancel-after-fill race by rejecting the cancel', () => {
    const ex = setup();
    const { order } = ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    expectCode(() => ex.cancelOrder('alice', order.id, NOW), 'ORDER_NOT_CANCELLABLE');
  });

  it('forbids cancelling someone else’s order', () => {
    const ex = setup();
    const { order } = ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 10 }, NOW);
    expectCode(() => ex.cancelOrder('bob', order.id, NOW), 'FORBIDDEN');
  });
});

describe('settlement', () => {
  function withPositions() {
    const ex = setup();
    ex.placeOrder('alice', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 30, shares: 20 }, NOW);
    ex.placeOrder('bob', { clientOrderId: cid(), marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 70, shares: 20 }, NOW);
    ex.placeOrder('carol', { clientOrderId: cid(), marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 20, shares: 25 }, NOW); // resting
    return ex;
  }

  it('pays $1 per winning share from collateral and zeroes losers', () => {
    const ex = withPositions();
    const aliceBefore = cash(ex, 'alice');
    const carolTotal = cash(ex, 'carol') + ex.getAccount('carol').lockedMicro;
    ex.resolveMarket('m1', 'YES', NOW + 10);
    expect(cash(ex, 'alice') - aliceBefore).toBe(20_000_000);
    expect(ex.getPosition('bob', 'm1', 'NO')!.settled).toMatchObject({ outcome: 'YES', payoutMicro: 0 });
    expect(ex.state.collateralMicro.m1).toBe(0);
    expect(cash(ex, 'carol')).toBe(carolTotal); // resting order cancelled, funds back
    expect(ex.getMarket('m1').status).toBe('RESOLVED');
  });

  it('refunds stakes on void and keeps total money constant', () => {
    const ex = withPositions();
    const total = checkInvariants(ex.state).totalMicro;
    ex.voidMarket('m1', 'test', NOW + 10);
    expect(ex.getPosition('alice', 'm1', 'YES')!.settled).toMatchObject({ outcome: 'VOID', payoutMicro: 6_000_000 });
    expect(ex.getPosition('bob', 'm1', 'NO')!.settled).toMatchObject({ outcome: 'VOID', payoutMicro: 14_000_000 });
    const after = checkInvariants(ex.state);
    expect(after.problems).toEqual([]);
    expect(after.totalMicro).toBe(total);
  });
});
