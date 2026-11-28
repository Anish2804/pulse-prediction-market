import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import clsx from 'clsx';
import type { Market, Outcome, Side } from '@/engine/types';
import { useFeed, useTicker } from '@/client/live';
import { useMarket, useMarkets, usePortfolio, useCancelOrder, usePending } from '@/client/queries';
import { TradeTicket } from '@/features/trade/TradeTicket';
import { OrderBook } from './OrderBook';
import { RecentTrades } from './RecentTrades';
import { Badge, Button, EmptyState, ErrorBoundary, ErrorState, Segmented, Skeleton } from '@/ui/primitives';
import { Change, ClosesIn, LiveScore, Probability, StatusBadge, StrikeLine } from '@/ui/market-bits';
import { formatAvgCents, formatClock, formatDateTime, formatPnl, formatShares, formatUsd, formatUsdCents, formatVolume } from '@/ui/format';
import { useMediaQuery, useServerNow } from '@/ui/hooks';
import { IconArrowLeft } from '@/ui/icons';
import { ReceiptButton } from '@/features/wallet/ReceiptButton';
import { useRecent } from '@/features/markets/recent';
import { DepthChart } from './DepthChart';

// The chart library is the heaviest dependency; load it only when a market page is opened.
const PriceChart = lazy(() => import('./PriceChart'));

export default function MarketPage() {
  const { slug = '' } = useParams();
  const q = useMarket(slug);

  useEffect(() => {
    if (q.data) document.title = `${q.data.summary.market.question} · PULSE`;
  }, [q.data]);

  if (q.isPending) return <MarketSkeleton />;
  if (q.isError || !q.data) {
    return (
      <div className="mx-auto max-w-lg py-16">
        <ErrorState title="Market not found" body="It may have been an Up/Down round that has since been archived." />
        <div className="text-center">
          <Link to="/" className="text-sm font-semibold text-accent-fg hover:underline">
            Back to markets
          </Link>
        </div>
      </div>
    );
  }
  return <MarketView market={q.data.summary.market} key={q.data.summary.market.id} />;
}

function MarketView({ market }: { market: Market }) {
  const ticker = useTicker(market.id);
  const visit = useRecent((s) => s.visit);
  useEffect(() => visit(market.id), [market.id, visit]);
  const [preset, setPreset] = useState<{ price: number; outcome: Outcome; side: Side; nonce: number }>();
  const onPick = useCallback((p: { price: number; outcome: Outcome; side: Side }) => setPreset({ ...p, nonce: Date.now() }), []);
  const status = ticker?.status ?? market.status;
  // Mount exactly one ticket: hidden duplicates would still subscribe, compute quotes and render.
  const isDesktop = useMediaQuery('(min-width: 1024px)');

  return (
    <div className="mx-auto max-w-7xl px-4 pb-24 pt-4 sm:pt-6">
      <Link to="/" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-text">
        <IconArrowLeft className="size-4" /> Markets
      </Link>

      <header className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted">
            <Badge>{market.category}</Badge>
            <StatusBadge market={market} ticker={ticker} />
            <Badge tone="warn">Simulated</Badge>
            {status === 'OPEN' && <ClosesIn closesAt={market.closesAt} />}
          </div>
          <h1 className="text-xl font-bold leading-tight text-balance sm:text-2xl">{market.question}</h1>
        </div>
        <div className="flex shrink-0 items-end gap-5">
          <div>
            <p className="text-xs text-muted">{market.yesLabel} chance</p>
            <p className="text-3xl font-bold">
              <Probability price={ticker?.price} />
            </p>
          </div>
        </div>
      </header>
      <MarketStats market={market} />

      {status !== 'OPEN' && <OutcomeBanner market={market} />}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-4">
          {market.kind === 'UPDOWN' && <UpDownPanel market={market} />}
          {market.kind === 'LIVE' && (
            <div className="card p-4">
              <LiveScore market={market} ticker={ticker} />
            </div>
          )}
          <ErrorBoundary label="Chart">
            <Suspense fallback={<Skeleton className="h-[22rem] w-full rounded-[var(--radius-card)]" />}>
              <PriceChart market={market} />
            </Suspense>
          </ErrorBoundary>
          {!isDesktop && (
            <ErrorBoundary label="Trade ticket">
              <TradeTicket market={market} limitPreset={preset} />
            </ErrorBoundary>
          )}
          <ErrorBoundary label="Depth chart">
            <DepthChart market={market} />
          </ErrorBoundary>
          <div className="grid gap-4 md:grid-cols-2">
            <ErrorBoundary label="Order book">
              <OrderBook market={market} onPickPrice={onPick} />
            </ErrorBoundary>
            <ErrorBoundary label="Recent trades">
              <RecentTrades market={market} />
            </ErrorBoundary>
          </div>
          <MarketTabs market={market} />
        </div>
        {isDesktop && (
          <aside>
            <div className="sticky top-20">
              <ErrorBoundary label="Trade ticket">
                <TradeTicket market={market} limitPreset={preset} hotkeys />
              </ErrorBoundary>
              <p className="mt-3 text-center text-[11px] text-faint">
                Shortcuts: <b>B</b>/<b>S</b> side · <b>Y</b>/<b>N</b> outcome · <b>M</b>/<b>L</b> type · <b>A</b> amount
              </p>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

/** Key market figures: price movement, volume, liquidity near the touch, open interest, trades. */
function MarketStats({ market }: { market: Market }) {
  const ticker = useTicker(market.id);
  const { data } = useMarket(market.id);
  const summary = data?.summary;
  const spread = ticker?.bid !== undefined && ticker.ask !== undefined ? ticker.ask - ticker.bid : undefined;
  const items: [string, React.ReactNode][] = [
    ['24h change', <Change key="c" cents={ticker?.change ?? 0} />],
    ['Volume', formatVolume(ticker?.volumeMicro ?? 0)],
    ['Liquidity ±5¢', formatVolume(ticker?.depthMicro ?? 0)],
    ['Spread', spread !== undefined ? `${spread}¢` : '—'],
    ['Open interest', summary ? `${summary.openInterestShares.toLocaleString('en-US')} pairs` : '—'],
    ['Trades', summary ? summary.tradeCount.toLocaleString('en-US') : '—'],
  ];
  return (
    <dl className="mb-5 grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line text-sm sm:grid-cols-6">
      {items.map(([k, v]) => (
        <div key={k} className="bg-surface px-3 py-2">
          <dt className="text-[11px] text-muted">{k}</dt>
          <dd className="tabular font-semibold">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function OutcomeBanner({ market }: { market: Market }) {
  const ticker = useTicker(market.id);
  const status = ticker?.status ?? market.status;
  const { data } = useMarket(market.id);
  const m = data?.summary.market ?? market;
  if (status === 'VOID') {
    return (
      <div role="status" className="mb-4 rounded-xl border border-warn/40 bg-warn/10 p-4 text-sm">
        <p className="font-semibold text-warn">Market voided</p>
        <p className="mt-1 text-muted">{m.voidReason ? `Reason: ${m.voidReason}. ` : ''}Every holder was refunded their stake.</p>
      </div>
    );
  }
  if (status === 'RESOLVED') {
    const yes = m.outcome === 'YES';
    return (
      <div role="status" className={clsx('mb-4 rounded-xl border p-4 text-sm', yes ? 'border-yes/40 bg-yes-dim' : 'border-no/40 bg-no-dim')}>
        <p className={clsx('font-semibold', yes ? 'text-yes' : 'text-no')}>Resolved: {yes ? m.yesLabel : m.noLabel}</p>
        <p className="mt-1 text-muted">
          Winning shares paid $1.00 each; losing shares settled at $0.
          {m.updown?.settleUsdCents && ` Settlement price ${formatUsdCents(m.updown.settleUsdCents)} vs open ${formatUsdCents(m.updown.strikeUsdCents)}.`}
        </p>
      </div>
    );
  }
  return (
    <div role="status" className="mb-4 rounded-xl border border-line bg-surface-2 p-4 text-sm text-muted">
      Trading has closed. Awaiting resolution.
    </div>
  );
}

function UpDownPanel({ market }: { market: Market }) {
  const now = useServerNow();
  const feed = useFeed();
  const meta = market.updown!;
  const spot = feed?.prices[meta.asset];
  const total = meta.roundEnd - meta.roundStart;
  const left = Math.max(0, meta.roundEnd - now);
  const pct = Math.min(100, ((total - left) / total) * 100);
  const { data: markets } = useMarkets();
  const history = useMemo(
    () =>
      (markets ?? [])
        .filter((m) => m.market.updown?.asset === meta.asset && m.market.id !== market.id && (m.market.status === 'RESOLVED' || m.market.status === 'VOID'))
        .sort((a, b) => b.market.closesAt - a.market.closesAt)
        .slice(0, 8),
    [markets, meta.asset, market.id],
  );
  return (
    <section className="card p-4" aria-label="Round status">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs text-muted">Round ends in</p>
          <p className="tabular text-3xl font-bold" aria-live="off">
            {formatClock(left)}
          </p>
        </div>
        <div className="min-w-56 flex-1 sm:max-w-sm">
          <StrikeLine market={market} spotUsdCents={spot?.usdCents} />
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-3" role="progressbar" aria-label="Round progress" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full bg-accent transition-[width] duration-1000 ease-linear" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-1.5 text-[11px] text-faint">
            Price source: {spot?.source === 'live' ? 'Coinbase public ticker (live)' : 'simulated feed (live feed unavailable)'}
          </p>
        </div>
      </div>
      {history.length > 0 && (
        <div className="mt-4 flex items-center gap-2">
          <span className="text-xs text-muted">Previous rounds</span>
          <ol className="flex gap-1">
            {history.map((h) => (
              <li key={h.market.id}>
                <Link
                  to={`/market/${h.market.slug}`}
                  title={`${formatDateTime(h.market.closesAt)}: ${h.market.status === 'VOID' ? 'void' : h.market.outcome === 'YES' ? 'Up' : 'Down'}`}
                  className={clsx(
                    'grid size-6 place-items-center rounded text-[11px] font-bold',
                    h.market.status === 'VOID' ? 'bg-warn/15 text-warn' : h.market.outcome === 'YES' ? 'bg-yes-dim text-yes' : 'bg-no-dim text-no',
                  )}
                >
                  {h.market.status === 'VOID' ? '–' : h.market.outcome === 'YES' ? '▲' : '▼'}
                  <span className="sr-only">{h.market.status === 'VOID' ? 'void' : h.market.outcome === 'YES' ? 'up' : 'down'}</span>
                </Link>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

type Tab = 'positions' | 'resolution' | 'about';

function MarketTabs({ market }: { market: Market }) {
  const [tab, setTab] = useState<Tab>('positions');
  return (
    <section className="card">
      <div className="border-b border-line px-4 py-2.5">
        <Segmented
          role="tablist"
          label="Market details"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'positions', label: 'Your positions' },
            { value: 'resolution', label: 'Resolution' },
            { value: 'about', label: 'Rules & fees' },
          ]}
        />
      </div>
      <div role="tabpanel" className="p-4">
        {tab === 'positions' && <MarketPositions market={market} />}
        {tab === 'resolution' && (
          <dl className="space-y-4 text-sm">
            <div>
              <dt className="font-semibold">Resolution source</dt>
              <dd className="mt-1 text-muted">{market.resolution.source}</dd>
            </div>
            <div>
              <dt className="font-semibold">Rules</dt>
              <dd className="mt-1 text-muted">{market.resolution.rules}</dd>
            </div>
            <div>
              <dt className="font-semibold">Edge cases</dt>
              <dd className="mt-1 text-muted">{market.resolution.edgeCases}</dd>
            </div>
            <div>
              <dt className="font-semibold">Trading closes</dt>
              <dd className="mt-1 text-muted">{formatDateTime(market.closesAt)}</dd>
            </div>
          </dl>
        )}
        {tab === 'about' && <RulesAndFees market={market} />}
      </div>
    </section>
  );
}

function RulesAndFees({ market }: { market: Market }) {
  const { data } = useMarket(market.id);
  const fees = data?.fees;
  return (
    <div className="space-y-3 text-sm text-muted">
      <p>{market.description}</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>Each share pays $1.00 if its outcome happens and $0 otherwise. A price of 56¢ ≈ 56% implied probability.</li>
        <li>Orders are matched in a central limit order book by price, then time. Trades execute at the resting order’s price.</li>
        <li>Market orders fill immediately at the best available prices; any unfilled part is cancelled. Limit orders rest until filled or cancelled.</li>
        <li>Orders must be between $4 and $50. You can always sell your entire position, even below $4.</li>
        <li>
          Fees: shares × rate × price × (1 − price), charged at match time.{' '}
          {fees && fees.takerBps > 0 && (
            <span className="text-text">
              This market: taker {(fees.takerBps / 100).toFixed(0)}%, maker {(fees.makerBps / 100).toFixed(0)}%.
            </span>
          )}
        </li>
      </ul>
    </div>
  );
}

function MarketPositions({ market }: { market: Market }) {
  const { data, isPending } = usePortfolio();
  const cancel = useCancelOrder();
  const pending = usePending((s) => s.pending);
  if (isPending || !data) return <Skeleton className="h-24" />;
  const positions = data.positions.filter((p) => p.marketId === market.id);
  const open = data.openOrders.filter((o) => o.marketId === market.id);
  const submitting = Object.values(pending).filter((p) => p.state === 'submitting' && p.input.marketId === market.id);
  const fills = data.activity.filter((a) => a.marketId === market.id && (a.kind === 'ORDER_FILLED' || a.kind === 'ORDER_PARTIAL') && a.tradeId).slice(0, 10);
  if (!positions.length && !open.length && !submitting.length) {
    return <EmptyState title="No positions in this market" body="Your open orders, filled shares and settled results for this market will appear here." />;
  }
  return (
    <div className="space-y-5">
      {(open.length > 0 || submitting.length > 0) && (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Open orders</h3>
          <ul className="divide-y divide-line">
            {submitting.map((p) => (
              <li key={p.clientOrderId} className="flex items-center justify-between py-2 text-sm">
                <span>
                  {p.input.side === 'BUY' ? 'Buy' : 'Sell'} {p.input.outcome === 'YES' ? market.yesLabel : market.noLabel}
                </span>
                <span className="text-muted">Submitting…</span>
              </li>
            ))}
            {open.map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="tabular">
                  {o.side === 'BUY' ? 'Buy' : 'Sell'} {o.outcome === 'YES' ? market.yesLabel : market.noLabel} · {formatShares(o.filledShares)}/{formatShares(o.shares)} @ {o.price}¢
                  {o.status === 'PARTIAL' && <Badge tone="info" className="ml-2">Partial</Badge>}
                </span>
                <Button size="sm" variant="danger" loading={Boolean(pending[`cancel:${o.id}`])} onClick={() => cancel.mutate(o.id)}>
                  Cancel
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {positions.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Positions</h3>
          <ul className="divide-y divide-line">
            {positions.map((p) => (
              <li key={p.outcome} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className={clsx('font-semibold', p.outcome === 'YES' ? 'text-yes' : 'text-no')}>
                  {p.outcomeLabel} · {formatShares(p.heldShares)} shares
                </span>
                <span className="tabular text-muted">
                  {p.bucket === 'ACTIVE' ? `avg ${formatAvgCents(p.avgPriceCents)} · value ${formatUsd(p.valueMicro)} · ` : p.settled ? `${p.settled.outcome === 'VOID' ? 'Refunded' : 'Paid'} ${formatUsd(p.settled.payoutMicro)} · ` : 'Closed · '}
                  <span className={clsx(p.realizedPnlMicro + p.unrealizedPnlMicro >= 0 ? 'text-yes' : 'text-no')}>P&L {formatPnl(p.realizedPnlMicro + p.unrealizedPnlMicro)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {fills.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Your fills</h3>
          <ul className="divide-y divide-line">
            {fills.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="text-muted">{a.text}</span>
                <ReceiptButton tradeId={a.tradeId!} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function MarketSkeleton() {
  return (
    <div className="mx-auto max-w-7xl space-y-4 px-4 pt-6" role="status" aria-label="Loading market">
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-8 w-2/3" />
      <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
        <Skeleton className="h-80" />
        <Skeleton className="h-96" />
      </div>
    </div>
  );
}
