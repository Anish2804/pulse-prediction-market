import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { useLeaderboard } from '@/client/queries';
import { Badge, ErrorState, LoadingBlock, Segmented } from '@/ui/primitives';
import { formatPnl, formatVolume } from '@/ui/format';

/** YeNo ranks traders "by volume and profit"; PULSE offers both views over the simulated session. */
export default function LeaderboardPage() {
  const [by, setBy] = useState<'pnl' | 'volume'>('pnl');
  const { data, isPending, isError, refetch } = useLeaderboard(by);
  useEffect(() => {
    document.title = 'Leaderboard · PULSE';
  }, []);
  return (
    <div className="mx-auto max-w-3xl px-4 pb-24 pt-5">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Leaderboard</h1>
          <p className="mt-1 text-sm text-muted">Traders in this simulated session, ranked by profit or volume. Bots are labelled.</p>
        </div>
        <Segmented label="Rank by" value={by} onChange={setBy} options={[{ value: 'pnl', label: 'Profit' }, { value: 'volume', label: 'Volume' }]} />
      </div>
      <div className="card overflow-hidden">
        {isPending ? (
          <LoadingBlock rows={6} className="p-4" />
        ) : isError ? (
          <ErrorState onRetry={() => void refetch()} />
        ) : (
          <table className="w-full text-sm">
            <caption className="sr-only">Leaderboard ranked by {by === 'pnl' ? 'profit' : 'volume'}</caption>
            <thead className="border-b border-line text-left text-[11px] uppercase tracking-wide text-faint">
              <tr>
                <th scope="col" className="px-4 py-2.5 font-medium">#</th>
                <th scope="col" className="px-4 py-2.5 font-medium">Trader</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Profit</th>
                <th scope="col" className="px-4 py-2.5 text-right font-medium">Volume</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {data?.map((r) => (
                <tr key={r.accountId} className={clsx(r.isYou && 'bg-accent/10')} aria-current={r.isYou ? 'true' : undefined}>
                  <td className="tabular px-4 py-3 font-semibold text-muted">{r.rank}</td>
                  <td className="px-4 py-3 font-medium">
                    {r.name} {r.isYou && <Badge tone="accent">You</Badge>} {r.isBot && <Badge>Bot</Badge>}
                  </td>
                  <td className={clsx('tabular px-4 py-3 text-right font-semibold', r.pnlMicro >= 0 ? 'text-yes' : 'text-no')}>{formatPnl(r.pnlMicro)}</td>
                  <td className="tabular px-4 py-3 text-right text-muted">{formatVolume(r.volumeMicro)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <p className="mt-3 text-xs text-faint">Market-making bots are excluded; they provide liquidity rather than compete.</p>
    </div>
  );
}
