import { memo } from 'react';
import clsx from 'clsx';
import type { Market } from '@/engine/types';
import type { PublicTrade } from '@/server/protocol';
import { useTrades } from '@/client/live';
import { formatShares, formatTimeSec } from '@/ui/format';
import { EmptyState, Skeleton } from '@/ui/primitives';

export function RecentTrades({ market }: { market: Market }) {
  const trades = useTrades(market.id);
  return (
    <section aria-labelledby="trades-title" className="card overflow-hidden">
      <header className="border-b border-line px-4 py-2.5">
        <h2 id="trades-title" className="text-sm font-semibold">
          Recent trades
        </h2>
      </header>
      {trades === undefined ? (
        <Skeleton className="m-4 h-24" />
      ) : trades.length === 0 ? (
        <EmptyState title="No trades yet" body="Trades appear here the moment they match." />
      ) : (
        <ol className="scrollbar-thin max-h-80 overflow-y-auto text-sm" aria-label="Most recent first">
          {trades.slice(0, 40).map((t) => (
            <TradeRow key={t.id} t={t} market={market} />
          ))}
        </ol>
      )}
    </section>
  );
}

const TradeRow = memo(function TradeRow({ t, market }: { t: PublicTrade; market: Market }) {
  const takerBoughtYes = (t.takerOutcome === 'YES') === (t.takerSide === 'BUY');
  const outcomeLabel = t.takerOutcome === 'YES' ? market.yesLabel : market.noLabel;
  const px = t.takerOutcome === 'YES' ? t.yesPrice : 100 - t.yesPrice;
  return (
    <li className={clsx('grid grid-cols-[1fr_auto_auto] items-center gap-3 px-4 py-1.5', t.mine && 'bg-accent/8')}>
      <span className={clsx('truncate font-medium', takerBoughtYes ? 'text-yes' : 'text-no')}>
        {t.takerSide === 'BUY' ? 'Buy' : 'Sell'} {outcomeLabel}
        {t.mine && <span className="ml-1.5 rounded bg-accent/20 px-1 text-[10px] font-bold uppercase text-accent-fg">You</span>}
      </span>
      <span className="tabular text-right">
        {px}¢ <span className="text-muted">× {formatShares(t.shares)}</span>
      </span>
      <time className="tabular text-right text-xs text-faint" dateTime={new Date(t.ts).toISOString()}>
        {formatTimeSec(t.ts)}
      </time>
    </li>
  );
});
