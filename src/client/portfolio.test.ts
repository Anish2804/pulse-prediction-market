import { describe, expect, it } from 'vitest';
import type { Order } from '@/engine/types';
import type { PortfolioSnapshot, PositionView } from '@/server/protocol';
import { mergePortfolio } from './portfolio';
import { flip } from '@/features/market/OrderBook';

const account = { id: 'you', name: 'You', isBot: false, cashMicro: 100, lockedMicro: 50, promoMicro: 0, createdAt: 0, volumeMicro: 0 };
const order = (id: string, status: Order['status']): Order => ({
  id,
  clientOrderId: id,
  accountId: 'you',
  marketId: 'm',
  outcome: 'YES',
  side: 'BUY',
  type: 'LIMIT',
  price: 40,
  shares: 10,
  filledShares: 0,
  spentMicro: 0,
  reservedMicro: 50,
  status,
  createdAt: 1,
  updatedAt: 1,
  seq: 1,
});
const pos = (outcome: 'YES' | 'NO', value: number): PositionView =>
  ({ marketId: 'm', outcome, valueMicro: value, unrealizedPnlMicro: 1, realizedPnlMicro: 2, boughtShares: 1, heldShares: 1, updatedAt: 1 }) as PositionView;
const base: PortfolioSnapshot = {
  account,
  positions: [],
  openOrders: [order('o1', 'OPEN')],
  orderHistory: [],
  activity: [],
  totals: { positionsValueMicro: 0, unrealizedPnlMicro: 0, realizedPnlMicro: 0, allTimePnlMicro: 0, totalValueMicro: 150 },
};

describe('mergePortfolio', () => {
  it('moves a filled order from Open to history', () => {
    const next = mergePortfolio(base, { orders: [{ ...order('o1', 'FILLED'), filledShares: 10 }] });
    expect(next.openOrders).toEqual([]);
    expect(next.orderHistory[0]?.status).toBe('FILLED');
  });

  it('upserts positions and recomputes totals', () => {
    const a = mergePortfolio(base, { positions: [pos('YES', 300)] });
    const b = mergePortfolio(a, { positions: [pos('YES', 500), pos('NO', 100)] });
    expect(b.positions).toHaveLength(2);
    expect(b.totals.positionsValueMicro).toBe(600);
    expect(b.totals.totalValueMicro).toBe(100 + 50 + 600);
  });

  it('dedupes activity and keeps newest first', () => {
    const act = (id: string) => ({ id, accountId: 'you', kind: 'ORDER_PLACED' as const, ts: 1, text: id });
    const a = mergePortfolio(base, { activity: [act('1'), act('2')] });
    const b = mergePortfolio(a, { activity: [act('2'), act('3')] });
    expect(b.activity.map((x) => x.id)).toEqual(['3', '2', '1']);
  });

  it('keeps unchanged slices referentially equal (cheap re-renders)', () => {
    const next = mergePortfolio(base, { account: { ...account, cashMicro: 1 } });
    expect(next.openOrders).toBe(base.openOrders);
    expect(next.positions).toBe(base.positions);
  });
});

describe('order book NO perspective', () => {
  it('derives NO bids from YES asks and vice versa', () => {
    const v = flip([{ price: 40, shares: 5, orders: 1 }], [{ price: 45, shares: 7, orders: 2 }]);
    expect(v.bids).toEqual([{ price: 55, shares: 7, orders: 2 }]);
    expect(v.asks).toEqual([{ price: 60, shares: 5, orders: 1 }]);
  });
});
