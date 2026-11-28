import { memo, useMemo } from 'react';
import type { Market } from '@/engine/types';
import { useBook } from '@/client/live';
import { Skeleton } from '@/ui/primitives';
import { formatShares } from '@/ui/format';

const W = 600;
const H = 140;

/**
 * Cumulative market depth in YES prices: bids (buyers of YES) step down to the left of the
 * spread, asks step up to the right. Plain SVG, recomputed only when the book changes.
 * A text summary makes the same information available to screen readers.
 */
export const DepthChart = memo(function DepthChart({ market }: { market: Market }) {
  const book = useBook(market.id);
  const geo = useMemo(() => {
    let cum = 0;
    const bids = book.bids.map((l) => ({ price: l.price, cum: (cum += l.shares) }));
    cum = 0;
    const asks = book.asks.map((l) => ({ price: l.price, cum: (cum += l.shares) }));
    const maxCum = Math.max(1, bids.at(-1)?.cum ?? 0, asks.at(-1)?.cum ?? 0);
    const lo = Math.max(1, (bids.at(-1)?.price ?? 50) - 2);
    const hi = Math.min(99, (asks.at(-1)?.price ?? 50) + 2);
    const span = Math.max(4, hi - lo);
    const x = (p: number) => ((p - lo) / span) * W;
    const y = (c: number) => H - (c / maxCum) * (H - 8);
    // Step paths: depth is constant between price levels.
    const bidPath = bids.length
      ? `M ${x(bids[0]!.price)} ${H} ` + bids.map((b, i) => `L ${x(b.price)} ${y(b.cum)} L ${x(bids[i + 1]?.price ?? lo)} ${y(b.cum)}`).join(' ') + ` L ${x(lo)} ${H} Z`
      : '';
    const askPath = asks.length
      ? `M ${x(asks[0]!.price)} ${H} ` + asks.map((a, i) => `L ${x(a.price)} ${y(a.cum)} L ${x(asks[i + 1]?.price ?? hi)} ${y(a.cum)}`).join(' ') + ` L ${x(hi)} ${H} Z`
      : '';
    const within = (levels: { price: number; shares: number }[], best: number | undefined, side: 'bid' | 'ask') =>
      best === undefined ? 0 : levels.filter((l) => (side === 'bid' ? best - l.price : l.price - best) <= 10).reduce((s, l) => s + l.shares, 0);
    return {
      bidPath,
      askPath,
      lo,
      hi,
      mid: bids[0] && asks[0] ? x((bids[0].price + asks[0].price) / 2) : W / 2,
      bidDepth: within(book.bids, book.bids[0]?.price, 'bid'),
      askDepth: within(book.asks, book.asks[0]?.price, 'ask'),
    };
  }, [book]);

  return (
    <section aria-labelledby="depth-title" className="card p-4">
      <div className="mb-2 flex items-baseline justify-between">
        <h2 id="depth-title" className="text-sm font-semibold">
          Market depth <span className="font-normal text-faint">({market.yesLabel} price)</span>
        </h2>
        <p className="tabular text-xs text-muted">
          <span className="text-yes">{formatShares(geo.bidDepth)}</span> bid · <span className="text-no">{formatShares(geo.askDepth)}</span> ask
          <span className="text-faint"> within 10¢</span>
        </p>
      </div>
      {!book.ready ? (
        <Skeleton className="h-[140px] w-full" />
      ) : (
        <>
          <p className="sr-only">
            Cumulative depth: {geo.bidDepth} shares bid and {geo.askDepth} shares offered within 10 cents of the best prices.
          </p>
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-[140px] w-full" aria-hidden="true" focusable="false">
            <path d={geo.bidPath} fill="rgb(47 208 140 / 0.18)" stroke="#2fd08c" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            <path d={geo.askPath} fill="rgb(255 92 122 / 0.18)" stroke="#ff5c7a" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            <line x1={geo.mid} x2={geo.mid} y1="0" y2={H} stroke="var(--color-line-strong)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
          </svg>
          <div className="tabular mt-1 flex justify-between text-[11px] text-faint" aria-hidden="true">
            <span>{geo.lo}¢</span>
            <span>{geo.hi}¢</span>
          </div>
        </>
      )}
    </section>
  );
});
