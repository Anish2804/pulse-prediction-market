import { useEffect, useMemo } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import type { Market } from '@/engine/types';
import { useFeed, useQuote, useTicker } from '@/client/live';
import { useMarkets } from '@/client/queries';
import { EmptyState, LoadingBlock } from '@/ui/primitives';
import { Probability, ProbabilityBar } from '@/ui/market-bits';
import { formatClock, formatUsdCents } from '@/ui/format';
import { useServerNow } from '@/ui/hooks';
import { MarketCard, useQuickTrade } from './MarketCard';

export function LivePage() {
  const { data, isPending } = useMarkets();
  const now = useServerNow();
  useEffect(() => {
    document.title = 'Live · PULSE';
  }, []);
  // Regroup at most every 30s (not every clock tick) so cards don't reshuffle under the cursor.
  const bucket = Math.floor(now / 30_000);
  const groups = useMemo(() => {
    const ref = bucket * 30_000;
    const open = (data ?? []).filter((m) => m.market.status === 'OPEN' && m.market.closesAt > ref).map((m) => m.market);
    return {
      inPlay: open.filter((m) => m.kind === 'LIVE'),
      updown: open.filter((m) => m.kind === 'UPDOWN'),
      closing: open.filter((m) => m.kind === 'EVENT').sort((a, b) => a.closesAt - b.closesAt).slice(0, 4),
    };
  }, [data, bucket]);
  return (
    <div className="mx-auto max-w-7xl space-y-8 px-4 pb-24 pt-5">
      <header>
        <h1 className="text-2xl font-bold">Live</h1>
        <p className="mt-1 text-sm text-muted">In-play matches, short Up/Down rounds and markets closing soon. Prices update as orders flow.</p>
      </header>
      {isPending ? (
        <LoadingBlock rows={4} />
      ) : (
        <>
          <Group title="In play" markets={groups.inPlay} empty="No matches in play right now; the next kicks off shortly." />
          <Group title="Up/Down rounds" markets={groups.updown} empty="The next round opens at the top of the next 5 minutes." />
          <Group title="Closing soon" markets={groups.closing} empty="Nothing closing soon." />
        </>
      )}
      <p className="text-xs text-faint">All matches use fictional teams and are simulated minute by minute. They are not real fixtures.</p>
    </div>
  );
}

function Group({ title, markets, empty }: { title: string; markets: Market[]; empty: string }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">{title}</h2>
      {markets.length === 0 ? (
        <div className="card">
          <EmptyState title={empty} />
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {markets.map((m) => (
            <MarketCard key={m.id} market={m} />
          ))}
        </div>
      )}
    </section>
  );
}

export function UpDownPage() {
  const { data, isPending } = useMarkets();
  useEffect(() => {
    document.title = 'Up/Down · PULSE';
  }, []);
  const byAsset = useMemo(() => {
    const out: Record<'BTC' | 'ETH', { current?: Market; past: Market[] }> = { BTC: { past: [] }, ETH: { past: [] } };
    for (const s of data ?? []) {
      const m = s.market;
      if (!m.updown) continue;
      const slot = out[m.updown.asset];
      if (m.status === 'OPEN') {
        if (!slot.current || m.closesAt > slot.current.closesAt) slot.current = m;
      } else if (m.status === 'RESOLVED' || m.status === 'VOID') slot.past.push(m);
    }
    for (const v of Object.values(out)) v.past.sort((a, b) => b.closesAt - a.closesAt);
    return out;
  }, [data]);
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 pb-24 pt-5">
      <header>
        <h1 className="text-2xl font-bold">Up/Down</h1>
        <p className="mt-1 text-sm text-muted">One question on a short clock: will the asset be higher at the end of the round than at the start? Rounds last 5 minutes.</p>
      </header>
      {isPending ? (
        <LoadingBlock rows={3} />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {(['BTC', 'ETH'] as const).map((a) => (
            <RoundCard key={a} asset={a} market={byAsset[a].current} past={byAsset[a].past} />
          ))}
        </div>
      )}
      <p className="text-xs text-faint">
        Prices come from Coinbase’s public ticker when reachable, otherwise a clearly labelled simulated feed. Rounds are voided (stakes refunded) if the feed is stale at the end or the source changes mid-round. The 5-minute round length is a PULSE choice; YeNo does not publish its round length.
      </p>
    </div>
  );
}

function RoundCard({ asset, market, past }: { asset: 'BTC' | 'ETH'; market: Market | undefined; past: Market[] }) {
  const now = useServerNow();
  const feed = useFeed();
  const ticker = useTicker(market?.id);
  const quote = useQuote(market?.id);
  const openQuick = useQuickTrade((s) => s.open);
  const spot = feed?.prices[asset];
  if (!market?.updown) {
    return (
      <div className="card p-6">
        <EmptyState title={`Next ${asset} round opening…`} body="Rounds open on 5-minute boundaries." />
      </div>
    );
  }
  const meta = market.updown;
  const left = Math.max(0, meta.roundEnd - now);
  const up = spot ? spot.usdCents > meta.strikeUsdCents : undefined;
  const diff = spot ? ((spot.usdCents - meta.strikeUsdCents) / meta.strikeUsdCents) * 100 : 0;
  return (
    <article className="card flex flex-col gap-4 p-5">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-bold">{asset === 'BTC' ? 'Bitcoin' : 'Ethereum'}</h2>
        <span className={clsx('tabular rounded-lg px-2.5 py-1 text-lg font-bold', left < 30_000 ? 'bg-warn/15 text-warn' : 'bg-surface-3')} aria-label={`${Math.ceil(left / 1000)} seconds left`}>
          {formatClock(left)}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-xs text-muted">Open price</dt>
          <dd className="tabular font-semibold">{formatUsdCents(meta.strikeUsdCents)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">Now</dt>
          <dd className={clsx('tabular font-semibold', up === undefined ? '' : up ? 'text-yes' : 'text-no')}>
            {spot ? `${formatUsdCents(spot.usdCents)} (${diff >= 0 ? '+' : ''}${diff.toFixed(3)}%)` : '—'}
          </dd>
        </div>
      </dl>
      <div>
        <div className="mb-1.5 flex justify-between text-sm">
          <span>
            Up <Probability price={ticker?.price} />
          </span>
          <span className="text-muted">Down {ticker ? `${100 - ticker.price}%` : '—'}</span>
        </div>
        <ProbabilityBar price={ticker?.price ?? 50} yesLabel="Up" noLabel="Down" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" onClick={() => openQuick(market, 'YES')} className="h-12 rounded-lg bg-yes font-bold text-[#04150d] hover:brightness-110">
          ▲ Up {quote?.buyYes !== undefined ? `${quote.buyYes}¢` : ''}
        </button>
        <button type="button" onClick={() => openQuick(market, 'NO')} className="h-12 rounded-lg bg-no font-bold text-[#1d0308] hover:brightness-110">
          ▼ Down {quote?.buyNo !== undefined ? `${quote.buyNo}¢` : ''}
        </button>
      </div>
      <div className="flex items-center justify-between">
        <Link to={`/market/${market.slug}`} className="text-sm font-semibold text-accent-fg hover:underline">
          Order book & chart →
        </Link>
        <ol className="flex gap-1" aria-label="Previous rounds, newest first">
          {past.slice(0, 6).map((p) => (
            <li
              key={p.id}
              className={clsx('grid size-6 place-items-center rounded text-[11px] font-bold', p.status === 'VOID' ? 'bg-warn/15 text-warn' : p.outcome === 'YES' ? 'bg-yes-dim text-yes' : 'bg-no-dim text-no')}
            >
              <span aria-hidden="true">{p.status === 'VOID' ? '–' : p.outcome === 'YES' ? '▲' : '▼'}</span>
              <span className="sr-only">{p.status === 'VOID' ? 'Void' : p.outcome === 'YES' ? 'Up' : 'Down'}</span>
            </li>
          ))}
        </ol>
      </div>
    </article>
  );
}
