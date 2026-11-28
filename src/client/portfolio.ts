import type { Activity, Order } from '@/engine/types';
import type { AccountDelta, PortfolioSnapshot, PositionView } from '@/server/protocol';

/**
 * Merge an account-channel delta into the cached portfolio snapshot.
 * Pure function: easy to unit-test, and TanStack Query's structural sharing keeps unchanged
 * rows referentially equal so memoised rows don't re-render.
 */
export function mergePortfolio(prev: PortfolioSnapshot, d: AccountDelta): PortfolioSnapshot {
  const account = d.account ?? prev.account;

  let openOrders = prev.openOrders;
  let orderHistory = prev.orderHistory;
  if (d.orders?.length) {
    openOrders = [...openOrders];
    orderHistory = [...orderHistory];
    for (const o of d.orders) {
      openOrders = openOrders.filter((x) => x.id !== o.id);
      orderHistory = orderHistory.filter((x) => x.id !== o.id);
      if (isLive(o)) openOrders.unshift(o);
      else orderHistory.unshift(o);
    }
    openOrders.sort((a, b) => b.createdAt - a.createdAt);
    orderHistory = orderHistory.slice(0, 200);
  }

  let positions = prev.positions;
  if (d.positions?.length) {
    const byKey = new Map(positions.map((p) => [key(p), p]));
    for (const p of d.positions) {
      if (p.boughtShares > 0 || p.heldShares > 0) byKey.set(key(p), p);
    }
    positions = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  let activity = prev.activity;
  if (d.activity?.length) {
    const seen = new Set(activity.map((a) => a.id));
    const fresh: Activity[] = d.activity.filter((a) => !seen.has(a.id)).reverse();
    activity = [...fresh, ...activity].slice(0, 300);
  }

  return { account, positions, openOrders, orderHistory, activity, totals: computeTotals(account, positions) };
}

const isLive = (o: Order) => o.status === 'OPEN' || o.status === 'PARTIAL';
const key = (p: PositionView) => `${p.marketId}|${p.outcome}`;

export function computeTotals(account: PortfolioSnapshot['account'], positions: PositionView[]): PortfolioSnapshot['totals'] {
  let value = 0;
  let unrealized = 0;
  let realized = 0;
  for (const p of positions) {
    value += p.valueMicro;
    unrealized += p.unrealizedPnlMicro;
    realized += p.realizedPnlMicro;
  }
  return {
    positionsValueMicro: value,
    unrealizedPnlMicro: unrealized,
    realizedPnlMicro: realized,
    allTimePnlMicro: realized + unrealized,
    totalValueMicro: account.cashMicro + account.lockedMicro + value,
  };
}
