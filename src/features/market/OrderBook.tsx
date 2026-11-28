import { memo, useMemo } from 'react';
import clsx from 'clsx';
import type { BookLevel, Market, Outcome, Side } from '@/engine/types';
import { useBook } from '@/client/live';
import { Segmented, Skeleton } from '@/ui/primitives';
import { formatShares } from '@/ui/format';
import { useSettings } from '@/ui/hooks';

const DEPTH = 9;

interface Row {
  price: number;
  shares: number;
  cumShares: number;
  cumUsd: number;
}

/**
 * Order book for one outcome perspective.
 * The engine keeps ONE book in YES prices; the NO view is derived (NO bid = 100 − YES ask).
 * Click a row to pre-fill a limit order at that price.
 */
export function OrderBook({ market, onPickPrice }: { market: Market; onPickPrice?: (p: { price: number; outcome: Outcome; side: Side }) => void }) {
  const book = useBook(market.id);
  const perspective = useSettings((s) => s.bookPerspective);
  const setSetting = useSettings((s) => s.set);

  const { bids, asks, spread, mid, maxCum } = useMemo(() => {
    const view = perspective === 'YES' ? { bids: book.bids, asks: book.asks } : flip(book.bids, book.asks);
    const b = cumulative(view.bids.slice(0, DEPTH));
    const a = cumulative(view.asks.slice(0, DEPTH));
    const bestBid = b[0]?.price;
    const bestAsk = a[0]?.price;
    return {
      bids: b,
      asks: a.slice().reverse(), // highest ask on top, best ask next to the spread
      spread: bestBid !== undefined && bestAsk !== undefined ? bestAsk - bestBid : undefined,
      mid: bestBid !== undefined && bestAsk !== undefined ? (bestBid + bestAsk) / 2 : undefined,
      maxCum: Math.max(1, b.at(-1)?.cumShares ?? 0, a.at(-1)?.cumShares ?? 0),
    };
  }, [book, perspective]);

  const label = perspective === 'YES' ? market.yesLabel : market.noLabel;

  return (
    <section aria-labelledby="orderbook-title" className="card overflow-hidden">
      <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <h2 id="orderbook-title" className="text-sm font-semibold">
          Order book
        </h2>
        <Segmented
          size="sm"
          label="Order book outcome"
          value={perspective}
          onChange={(v) => setSetting('bookPerspective', v)}
          options={[
            { value: 'YES', label: market.yesLabel },
            { value: 'NO', label: market.noLabel },
          ]}
        />
      </header>
      {!book.ready ? (
        <div className="space-y-1.5 p-4">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : (
        <table className="w-full text-sm">
          <caption className="sr-only">
            {label} order book: asks (sell offers) above the spread, bids (buy offers) below. Prices in cents.
          </caption>
          <thead>
            <tr className="text-[11px] uppercase tracking-wide text-faint">
              <th scope="col" className="px-4 py-1.5 text-left font-medium">
                Price
              </th>
              <th scope="col" className="px-4 py-1.5 text-right font-medium">
                Shares
              </th>
              <th scope="col" className="px-4 py-1.5 text-right font-medium">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {asks.length === 0 && <EmptyRow text="No asks" />}
            {asks.map((r) => (
              <BookRow key={`a${r.price}`} row={r} side="ASK" maxCum={maxCum} onPick={onPickPrice && (() => onPickPrice({ price: r.price, outcome: perspective, side: 'BUY' }))} />
            ))}
            <tr className="border-y border-line bg-surface-2/50">
              <td colSpan={3} className="px-4 py-1.5 text-xs text-muted">
                <span className="tabular">
                  {mid !== undefined ? `Mid ${mid.toFixed(1)}¢` : 'No two-sided market'} {spread !== undefined && <span className="text-faint">· Spread {spread}¢</span>}
                </span>
              </td>
            </tr>
            {bids.map((r) => (
              <BookRow key={`b${r.price}`} row={r} side="BID" maxCum={maxCum} onPick={onPickPrice && (() => onPickPrice({ price: r.price, outcome: perspective, side: 'SELL' }))} />
            ))}
            {bids.length === 0 && <EmptyRow text="No bids" />}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Memoised: a row only re-renders when its own numbers change. */
const BookRow = memo(function BookRow({ row, side, maxCum, onPick }: { row: Row; side: 'BID' | 'ASK'; maxCum: number; onPick?: (() => void) | undefined }) {
  const pct = (row.cumShares / maxCum) * 100;
  const color = side === 'BID' ? 'rgb(47 208 140 / 0.12)' : 'rgb(255 92 122 / 0.12)';
  return (
    // Depth bar drawn as a row gradient: no extra DOM, no layout work.
    <tr style={{ background: `linear-gradient(to left, ${color} ${pct}%, transparent ${pct}%)` }}>
      <td className="px-4 py-[3px]">
        <button
          type="button"
          onClick={onPick}
          disabled={!onPick}
          className={clsx('tabular font-semibold', side === 'BID' ? 'text-yes' : 'text-no', onPick && 'hover:underline')}
          aria-label={`${side === 'BID' ? 'Bid' : 'Ask'} ${row.price} cents, ${row.shares} shares. ${side === 'ASK' ? 'Buy' : 'Sell'} at this price`}
        >
          {row.price}¢
        </button>
      </td>
      <td className="tabular px-4 py-[3px] text-right">{formatShares(row.shares)}</td>
      <td className="tabular px-4 py-[3px] text-right text-muted">${row.cumUsd.toFixed(0)}</td>
    </tr>
  );
});

function EmptyRow({ text }: { text: string }) {
  return (
    <tr>
      <td colSpan={3} className="px-4 py-2 text-center text-xs text-faint">
        {text}
      </td>
    </tr>
  );
}

function cumulative(levels: BookLevel[]): Row[] {
  let shares = 0;
  let usd = 0;
  return levels.map((l) => {
    shares += l.shares;
    usd += (l.shares * l.price) / 100;
    return { price: l.price, shares: l.shares, cumShares: shares, cumUsd: usd };
  });
}

/** NO perspective: NO bids come from YES asks, NO asks from YES bids. */
export function flip(bids: BookLevel[], asks: BookLevel[]) {
  return {
    bids: asks.map((l) => ({ ...l, price: 100 - l.price })),
    asks: bids.map((l) => ({ ...l, price: 100 - l.price })),
  };
}
