import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import clsx from 'clsx';
import { DISPLAY_CATEGORIES, type Market } from '@/engine/types';
import { getRegistry, useFeed } from '@/client/live';
import { useMarkets } from '@/client/queries';
import type { MarketSummary } from '@/server/protocol';
import { EmptyState, ErrorState, Kbd } from '@/ui/primitives';
import { IconSearch, IconX } from '@/ui/icons';
import { useHotkeys } from '@/ui/hooks';
import { formatVolume } from '@/ui/format';
import { MarketCard, MarketCardSkeleton } from './MarketCard';
import { RecentlyViewed } from './recent';

type Sort = 'trending' | 'volume' | 'closing' | 'newest';
const SORTS: { value: Sort; label: string }[] = [
  { value: 'trending', label: 'Trending' },
  { value: 'volume', label: 'Volume' },
  { value: 'closing', label: 'Closing soon' },
  { value: 'newest', label: 'Newest' },
];
const CATS = ['All', 'Trending', ...DISPLAY_CATEGORIES] as const;

/**
 * Filters live in the URL (?cat=&q=&sort=&status=): shareable, survive reload, and the back
 * button does what people expect. Sorting uses a snapshot of volumes taken when the filter
 * changes, NOT on every tick, so cards never jump around under the cursor.
 */
export default function HomePage() {
  const [params, setParams] = useSearchParams();
  const cat = params.get('cat') ?? 'All';
  const q = params.get('q') ?? '';
  const sort = (params.get('sort') as Sort) ?? 'trending';
  const status = params.get('status') === 'resolved' ? 'resolved' : 'open';
  const deferredQ = useDeferredValue(q);
  const search = useRef<HTMLInputElement>(null);
  const markets = useMarkets();

  useEffect(() => {
    document.title = 'PULSE · Real-Time Prediction Market Trading Terminal';
  }, []);
  useHotkeys({ '/': () => search.current?.focus() });

  const set = (k: string, v: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (v === null || v === '' || (k === 'cat' && v === 'All') || (k === 'sort' && v === 'trending') || (k === 'status' && v === 'open')) next.delete(k);
        else next.set(k, v);
        return next;
      },
      { replace: k === 'q' },
    );

  const live = useMemo(() => (markets.data ?? []).filter((m) => m.market.status === 'OPEN' && (m.market.kind === 'LIVE' || m.market.kind === 'UPDOWN')).map((m) => m.market), [markets.data]);

  const list = useMemo(() => {
    const data = markets.data ?? [];
    const needle = deferredQ.trim().toLowerCase();
    const volumes = getRegistry().ticker.entries();
    const filtered = data.filter((s) => {
      const m = s.market;
      if (status === 'open' ? m.status !== 'OPEN' : m.status === 'OPEN') return false;
      if (status === 'open' && m.kind === 'UPDOWN') return false; // shown in the live rail and on /updown
      if (cat === 'Trending' && !m.tags.includes('Trending')) return false;
      if (cat !== 'All' && cat !== 'Trending' && m.category !== cat) return false;
      if (needle && !`${m.question} ${m.category} ${m.tags.join(' ')}`.toLowerCase().includes(needle)) return false;
      return true;
    });
    const vol = (s: MarketSummary) => volumes.get(s.market.id)?.volumeMicro ?? s.ticker.volumeMicro;
    const score = (s: MarketSummary) => vol(s) * (s.market.tags.includes('Trending') ? 3 : 1) + (s.market.kind === 'LIVE' ? 1e12 : 0);
    const cmp: Record<Sort, (a: MarketSummary, b: MarketSummary) => number> = {
      trending: (a, b) => score(b) - score(a),
      volume: (a, b) => vol(b) - vol(a),
      closing: (a, b) => a.market.closesAt - b.market.closesAt,
      newest: (a, b) => b.market.createdAt - a.market.createdAt,
    };
    return filtered.sort(cmp[sort]).map((s) => s.market);
  }, [markets.data, deferredQ, cat, sort, status]);

  // Stable order: once a list is shown for these filters, keep existing cards where they are and
  // append markets that appear later (e.g. crypto markets created when the first price arrives,
  // new Up/Down rounds). The order is recomputed only when the user changes filters/sort/search.
  const [order, setOrder] = useState<{ key: string; ids: string[] }>({ key: '', ids: [] });
  const filterKey = `${cat}|${sort}|${status}|${deferredQ}`;
  const nextIds = useMemo(() => {
    if (order.key !== filterKey || order.ids.length === 0) return list.map((m) => m.id);
    const present = new Set(list.map((m) => m.id));
    const known = new Set(order.ids);
    return [...order.ids.filter((id) => present.has(id)), ...list.filter((m) => !known.has(m.id)).map((m) => m.id)];
  }, [list, filterKey, order]);
  // Adjust state during render (no effect, no ref): converges after one extra render.
  if (order.key !== filterKey || order.ids.length !== nextIds.length || order.ids.some((id, i) => id !== nextIds[i])) {
    setOrder({ key: filterKey, ids: nextIds });
  }
  const byId = useMemo(() => new Map(list.map((m) => [m.id, m])), [list]);
  const stableList = nextIds.map((id) => byId.get(id)).filter((m): m is Market => Boolean(m));

  return (
    <div className="mx-auto max-w-7xl px-4 pb-24 pt-5">
      <Hero markets={markets.data} />

      {(markets.isPending || live.length > 0) && status === 'open' && !q && (cat === 'All' || cat === 'Trending') && (
        <section aria-labelledby="live-title" className="mb-7">
          <div className="mb-3 flex items-center gap-2">
            <span className="size-2 animate-pulse rounded-full bg-no" aria-hidden="true" />
            <h2 id="live-title" className="text-sm font-semibold uppercase tracking-wide">
              Live now
            </h2>
          </div>
          {/* Reserved height = measured rail height (310px cards + padding ≈ 318px), so the grid below never jumps. */}
          <div className="scrollbar-thin -mx-4 flex min-h-[20rem] snap-x gap-3 overflow-x-auto px-4 pb-2">
            {markets.isPending
              ? Array.from({ length: 4 }, (_, i) => (
                  <div key={i} className="w-[18.5rem] shrink-0">
                    <MarketCardSkeleton />
                  </div>
                ))
              : live.map((m) => <MarketCard key={m.id} market={m} variant="rail" />)}
          </div>
        </section>
      )}

      {status === 'open' && !q && cat === 'All' && <RecentlyViewed />}

      <section aria-labelledby="markets-title">
        <h2 id="markets-title" className="sr-only">
          All markets
        </h2>
        <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <nav aria-label="Categories" className="scrollbar-thin -mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 lg:mx-0 lg:px-0">
            {CATS.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={cat === c}
                onClick={() => set('cat', c)}
                className={clsx('whitespace-nowrap rounded-full border px-3 py-1.5 text-sm font-medium transition-colors', cat === c ? 'border-accent bg-accent/15 text-text' : 'border-line text-muted hover:border-line-strong hover:text-text')}
              >
                {c}
              </button>
            ))}
          </nav>
          <div className="flex gap-2">
            <div className="relative flex-1 lg:w-72 lg:flex-none">
              <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
              <label htmlFor="market-search" className="sr-only">
                Search markets
              </label>
              <input
                ref={search}
                id="market-search"
                type="search"
                value={q}
                onChange={(e) => set('q', e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && (set('q', null), e.currentTarget.blur())}
                placeholder="Search markets"
                className="h-10 w-full rounded-lg border border-line bg-surface pl-9 pr-16 text-sm outline-none placeholder:text-faint focus:border-accent"
              />
              <span className="absolute right-2.5 top-1/2 -translate-y-1/2">
                {q ? (
                  <button type="button" onClick={() => set('q', null)} aria-label="Clear search" className="text-faint hover:text-text">
                    <IconX className="size-4" />
                  </button>
                ) : (
                  <Kbd>/</Kbd>
                )}
              </span>
            </div>
            <label htmlFor="market-sort" className="sr-only">
              Sort markets
            </label>
            <select id="market-sort" value={sort} onChange={(e) => set('sort', e.target.value)} className="h-10 rounded-lg border border-line bg-surface px-3 text-sm outline-none focus:border-accent">
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <label htmlFor="market-status" className="sr-only">
              Market status
            </label>
            <select id="market-status" value={status} onChange={(e) => set('status', e.target.value)} className="h-10 rounded-lg border border-line bg-surface px-3 text-sm outline-none focus:border-accent">
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
            </select>
          </div>
        </div>

        <p className="sr-only" aria-live="polite">
          {markets.isSuccess ? `${list.length} markets shown` : ''}
        </p>

        {markets.isPending ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" role="status" aria-label="Loading markets">
            {Array.from({ length: 8 }, (_, i) => (
              <MarketCardSkeleton key={i} />
            ))}
          </div>
        ) : markets.isError ? (
          <ErrorState title="Couldn't load markets" body="The exchange didn't respond." onRetry={() => void markets.refetch()} />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<IconSearch className="size-6" />}
            title="No markets match"
            body={q ? `Nothing matches "${q}"${cat !== 'All' ? ` in ${cat}` : ''}.` : 'Try another category or status.'}
            action={
              <button type="button" onClick={() => setParams(new URLSearchParams())} className="text-sm font-semibold text-accent-fg hover:underline">
                Clear filters
              </button>
            }
          />
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {stableList.map((m: Market) => (
              <MarketCard key={m.id} market={m} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function Hero({ markets }: { markets: MarketSummary[] | undefined }) {
  const feed = useFeed();
  const open = markets?.filter((m) => m.market.status === 'OPEN');
  const live = open?.filter((m) => m.market.kind !== 'EVENT').length;
  const volume = markets?.reduce((s, m) => s + m.ticker.volumeMicro, 0) ?? 0;
  const liquidity = open?.reduce((s, m) => s + (getRegistry().ticker.get(m.market.id)?.depthMicro ?? m.ticker.depthMicro ?? 0), 0) ?? 0;
  return (
    <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Trade what happens next.</h1>
        <p className="mt-1 max-w-xl text-sm text-muted">YES/NO markets on a real-time order book. Every share pays $1 if it’s right. Simulated exchange with demo USDC.</p>
      </div>
      <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <div>
          <dt className="text-xs text-muted">Open markets</dt>
          <dd className="tabular min-w-[4.5rem] text-lg font-semibold">{open?.length ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Live now</dt>
          <dd className="tabular min-w-[4.5rem] text-lg font-semibold">{live ?? '—'}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Volume</dt>
          <dd className="tabular min-w-[4.5rem] text-lg font-semibold">{formatVolume(volume)}</dd>
        </div>
        <div className="hidden sm:block">
          <dt className="text-xs text-muted">Liquidity ±5¢</dt>
          <dd className="tabular min-w-[4.5rem] text-lg font-semibold">{formatVolume(liquidity)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Price feed</dt>
          <dd className={clsx('text-lg font-semibold', feed?.mode === 'live' ? 'text-yes' : 'text-warn')}>{feed?.mode === 'live' ? 'Live' : feed?.mode === 'connecting' ? '…' : 'Simulated'}</dd>
        </div>
      </dl>
    </div>
  );
}
