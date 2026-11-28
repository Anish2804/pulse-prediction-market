import { memo } from 'react';
import clsx from 'clsx';
import type { Market } from '@/engine/types';
import type { TickerEntry } from '@/server/protocol';
import { Badge } from './primitives';
import { IconDown, IconUp } from './icons';
import { formatDuration, formatUsdCents } from './format';
import { useServerNow, usePrevious } from './hooks';

/** Probability with an accessible label and an up/down flash on change. */
export const Probability = memo(function Probability({ price, className, flash = true }: { price: number | undefined; className?: string; flash?: boolean }) {
  const prev = usePrevious(price);
  const dir = flash && prev !== undefined && price !== undefined && price !== prev ? (price > prev ? 'up' : 'down') : undefined;
  return (
    <span
      key={dir ? `${price}-${dir}` : 'static'}
      className={clsx('tabular rounded px-0.5', dir === 'up' && 'animate-flash-up', dir === 'down' && 'animate-flash-down', className)}
      aria-label={price === undefined ? 'No price yet' : `${price} percent chance`}
    >
      {price === undefined ? '—' : `${price}%`}
    </span>
  );
});

export function Change({ cents, className }: { cents: number; className?: string }) {
  if (!cents) return <span className={clsx('tabular text-xs text-faint', className)}>0¢</span>;
  const up = cents > 0;
  return (
    <span className={clsx('tabular inline-flex items-center text-xs font-semibold', up ? 'text-yes' : 'text-no', className)}>
      {up ? <IconUp className="size-3" /> : <IconDown className="size-3" />}
      <span className="sr-only">{up ? 'up' : 'down'}</span>
      {Math.abs(cents)}¢
    </span>
  );
}

export function StatusBadge({ market, ticker }: { market: Market; ticker?: TickerEntry | undefined }) {
  const status = ticker?.status ?? market.status;
  if (status === 'RESOLVED') return <Badge tone={market.outcome === 'YES' ? 'yes' : 'no'}>Resolved {market.outcome === 'YES' ? market.yesLabel : market.noLabel}</Badge>;
  if (status === 'VOID') return <Badge tone="warn">Void · refunded</Badge>;
  if (status === 'CLOSED') return <Badge>Closed</Badge>;
  if (market.kind === 'LIVE') return <Badge tone="live">Live</Badge>;
  if (market.kind === 'UPDOWN') return <Badge tone="accent">Up/Down</Badge>;
  return null;
}

export function ClosesIn({ closesAt, className }: { closesAt: number; className?: string }) {
  const now = useServerNow();
  const left = closesAt - now;
  return (
    <span className={clsx('tabular', left < 60_000 && left > 0 && 'text-warn', className)}>
      {left > 0 ? `Closes in ${formatDuration(left)}` : 'Closed'}
    </span>
  );
}

/** Horizontal YES/NO bar, so probability is readable without relying on colour alone (text + width). */
export function ProbabilityBar({ price, yesLabel = 'Yes', noLabel = 'No' }: { price: number; yesLabel?: string; noLabel?: string }) {
  return (
    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-no/40" role="img" aria-label={`${yesLabel} ${price}%, ${noLabel} ${100 - price}%`}>
      <div className="h-full bg-yes transition-[width] duration-500" style={{ width: `${price}%` }} />
    </div>
  );
}

export function LiveScore({ market, ticker }: { market: Market; ticker?: TickerEntry | undefined }) {
  const now = useServerNow();
  const live = ticker?.live ?? market.live;
  if (!market.live || !live) return null;
  const started = now >= market.live.kickoff;
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="font-semibold">{market.live.home}</span>
      <span className="tabular rounded bg-surface-3 px-1.5 py-0.5 font-bold">
        {live.homeScore} – {live.awayScore}
      </span>
      <span className="font-semibold">{market.live.away}</span>
      <span className="tabular ml-auto text-no">{started ? `${Math.min(90, live.minute)}'` : `KO in ${formatDuration(market.live.kickoff - now)}`}</span>
    </div>
  );
}

export function StrikeLine({ market, spotUsdCents }: { market: Market; spotUsdCents?: number | undefined }) {
  if (!market.updown) return null;
  const up = spotUsdCents !== undefined && spotUsdCents > market.updown.strikeUsdCents;
  return (
    <div className="flex items-center justify-between text-xs">
      <span className="text-muted">
        Open <span className="tabular text-text">{formatUsdCents(market.updown.strikeUsdCents)}</span>
      </span>
      {spotUsdCents !== undefined && (
        <span className={clsx('tabular font-semibold', up ? 'text-yes' : 'text-no')}>
          Now {formatUsdCents(spotUsdCents)} {up ? '▲' : '▼'}
        </span>
      )}
    </div>
  );
}
