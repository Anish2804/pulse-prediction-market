import { memo } from 'react';
import { Link } from 'react-router';
import { create } from 'zustand';
import clsx from 'clsx';
import type { Market, Outcome } from '@/engine/types';
import { useFeed, useTicker } from '@/client/live';
import { Badge, Dialog } from '@/ui/primitives';
import { Change, ClosesIn, LiveScore, Probability, ProbabilityBar, StatusBadge, StrikeLine } from '@/ui/market-bits';
import { formatVolume } from '@/ui/format';
import { TradeTicket } from '@/features/trade/TradeTicket';

// One quick-trade dialog for the whole page (not one per card).
interface QuickTradeState {
  market: Market | null;
  outcome: Outcome;
  open(market: Market, outcome: Outcome): void;
  close(): void;
}
export const useQuickTrade = create<QuickTradeState>((set) => ({
  market: null,
  outcome: 'YES',
  open: (market, outcome) => set({ market, outcome }),
  close: () => set({ market: null }),
}));

export function QuickTradeDialog() {
  const { market, outcome, close } = useQuickTrade();
  return (
    <Dialog open={Boolean(market)} onClose={close} title="Quick trade" description={market?.question}>
      {market && <TradeTicket key={`${market.id}-${outcome}`} market={market} initialOutcome={outcome} compact onDone={close} />}
    </Dialog>
  );
}

/**
 * Market card. Memoised and subscribed to ONE ticker key, so when market A's price changes only
 * card A re-renders. The question is a stretched link (whole card clickable); the Yes/No buttons
 * sit above it so they remain separate, keyboard-reachable actions.
 */
export const MarketCard = memo(function MarketCard({ market, variant = 'grid' }: { market: Market; variant?: 'grid' | 'rail' }) {
  const t = useTicker(market.id);
  const openQuick = useQuickTrade((s) => s.open);
  const price = t?.price ?? 50;
  const status = t?.status ?? market.status;
  const tradable = status === 'OPEN';
  const buyYes = t?.ask;
  const buyNo = t?.bid !== undefined ? 100 - t.bid : undefined;

  return (
    <article
      className={clsx(
        'card group relative flex flex-col gap-3 p-4 transition-colors hover:border-line-strong',
        variant === 'rail' && 'w-[18.5rem] shrink-0 snap-start',
      )}
    >
      <div className="flex items-center gap-2 text-[11px] text-muted">
        <Badge>{market.category}</Badge>
        <StatusBadge market={market} ticker={t} />
        <span className="ml-auto">{tradable && <ClosesIn closesAt={market.closesAt} />}</span>
      </div>

      <h3 className="line-clamp-2 min-h-[2.6rem] font-semibold leading-snug">
        <Link to={`/market/${market.slug}`} className="after:absolute after:inset-0 after:rounded-[var(--radius-card)] focus-visible:outline-none">
          {market.question}
        </Link>
      </h3>

      {market.kind === 'LIVE' && <LiveScore market={market} ticker={t} />}
      {market.kind === 'UPDOWN' && <UpDownSpot market={market} />}

      <div className="flex items-end justify-between">
        <div>
          <p className="text-2xl font-bold leading-none">
            <Probability price={status === 'OPEN' ? t?.price : undefined} flash={variant === 'grid'} />
          </p>
          <p className="mt-1 text-[11px] text-muted">{market.yesLabel} chance</p>
        </div>
        <Change cents={t?.change ?? 0} />
      </div>
      <ProbabilityBar price={price} yesLabel={market.yesLabel} noLabel={market.noLabel} />

      {tradable ? (
        <div className="relative z-10 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => openQuick(market, 'YES')}
            className="flex h-9 items-center justify-between rounded-lg bg-yes-dim px-3 text-sm font-semibold text-yes transition-colors hover:bg-yes/25"
          >
            <span>
              <span className="sr-only">Buy </span>
              {market.yesLabel}
            </span>
            <span className="tabular">{buyYes !== undefined ? `${buyYes}¢` : '—'}</span>
            <span className="sr-only">: {market.question}</span>
          </button>
          <button
            type="button"
            onClick={() => openQuick(market, 'NO')}
            className="flex h-9 items-center justify-between rounded-lg bg-no-dim px-3 text-sm font-semibold text-no transition-colors hover:bg-no/25"
          >
            <span>
              <span className="sr-only">Buy </span>
              {market.noLabel}
            </span>
            <span className="tabular">{buyNo !== undefined ? `${buyNo}¢` : '—'}</span>
            <span className="sr-only">: {market.question}</span>
          </button>
        </div>
      ) : (
        <p className="text-sm text-muted">
          {status === 'RESOLVED' ? `Resolved ${market.outcome === 'YES' ? market.yesLabel : market.noLabel}` : status === 'VOID' ? 'Voided · stakes refunded' : 'Trading closed'}
        </p>
      )}

      <div className="flex items-center justify-between text-[11px] text-faint">
        <span className="tabular">
          {formatVolume(t?.volumeMicro ?? 0)} vol · {formatVolume(t?.depthMicro ?? 0)} liq
        </span>
        {market.tags.includes('Trending') && <span className="text-accent-fg">Trending</span>}
      </div>
    </article>
  );
});

function UpDownSpot({ market }: { market: Market }) {
  const feed = useFeed();
  return <StrikeLine market={market} spotUsdCents={market.updown ? feed?.prices[market.updown.asset]?.usdCents : undefined} />;
}

export function MarketCardSkeleton() {
  return (
    <div className="card flex flex-col gap-3 p-4" aria-hidden="true">
      <div className="skeleton h-4 w-24" />
      <div className="skeleton h-10 w-full" />
      <div className="skeleton h-8 w-20" />
      <div className="skeleton h-1.5 w-full" />
      <div className="grid grid-cols-2 gap-2">
        <div className="skeleton h-9" />
        <div className="skeleton h-9" />
      </div>
    </div>
  );
}
