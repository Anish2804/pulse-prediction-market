import { useEffect } from 'react';
import { Link } from 'react-router';
import { useConnection } from '@/client/live';
import { usePortfolio } from '@/client/queries';
import { getRuntime } from '@/client/runtime';
import { useWallet } from '@/features/wallet/wallet';
import { useRecent } from '@/features/markets/recent';
import { Badge, Button } from '@/ui/primitives';
import { formatDateTime, formatUsd, shortAddress } from '@/ui/format';
import { useSettings } from '@/ui/hooks';

export default function SettingsPage() {
  useEffect(() => {
    document.title = 'Settings · PULSE';
  }, []);
  const conn = useConnection();
  const settings = useSettings();
  const { data: account } = usePortfolio((p) => p.account);
  const { account: wallet, session } = useWallet();
  const clearRecent = useRecent((s) => s.clear);
  const recentCount = useRecent((s) => s.ids.length);

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 pb-24 pt-5">
      <h1 className="text-2xl font-bold">Settings</h1>

      <section className="card p-5" aria-labelledby="acct-title">
        <h2 id="acct-title" className="mb-3 font-semibold">
          Account
        </h2>
        <dl className="grid gap-2 text-sm sm:grid-cols-[12rem_1fr]">
          <dt className="text-muted">Exchange</dt>
          <dd>
            {conn.mode === 'server' ? <Badge tone="accent">Shared server</Badge> : <Badge>Demo (this browser)</Badge>}
          </dd>
          <dt className="text-muted">Trading account</dt>
          <dd className="tabular">{account ? (conn.mode === 'server' ? shortAddress(account.id) : 'Local demo account') : 'Not signed in'}</dd>
          {account && (
            <>
              <dt className="text-muted">Available / reserved</dt>
              <dd className="tabular">
                {formatUsd(account.cashMicro)} / {formatUsd(account.lockedMicro)}
              </dd>
              <dt className="text-muted">Account created</dt>
              <dd>{formatDateTime(account.createdAt)}</dd>
            </>
          )}
          <dt className="text-muted">Wallet</dt>
          <dd className="flex flex-wrap items-center gap-2">
            {wallet ? <span className="tabular">{shortAddress(wallet.address)}</span> : <span className="text-muted">Not connected</span>}
            {session ? <Badge tone="yes">Signed in until {formatDateTime(session.expiresAt)}</Badge> : null}
            <Link to="/wallet" className="text-sm font-semibold text-accent-fg underline underline-offset-2">
              Manage wallet
            </Link>
          </dd>
        </dl>
      </section>

      <section className="card p-5" aria-labelledby="trading-title">
        <h2 id="trading-title" className="mb-3 font-semibold">
          Trading
        </h2>
        <div className="space-y-4 text-sm">
          <label className="flex items-center justify-between gap-3">
            <span>
              <span className="block font-medium">Confirm before placing orders</span>
              <span className="text-muted">Shows a review dialog with the live re-quote. Turn off for one-click trading.</span>
            </span>
            <input type="checkbox" checked={settings.confirmOrders} onChange={(e) => settings.set('confirmOrders', e.target.checked)} className="size-5 shrink-0 accent-[var(--color-accent)]" />
          </label>
          <div>
            <label htmlFor="slip" className="block font-medium">
              Market-order slippage limit: <span className="tabular">{settings.slippageCents}¢</span>
            </label>
            <p className="text-muted">A market order never fills more than this many cents worse than the best price when you submit it.</p>
            <input id="slip" type="range" min={1} max={10} value={settings.slippageCents} onChange={(e) => settings.set('slippageCents', Number(e.target.value))} className="mt-2 w-full accent-[var(--color-accent)]" />
          </div>
          <fieldset>
            <legend className="font-medium">Default order-book outcome</legend>
            <div className="mt-2 flex gap-4">
              {(['YES', 'NO'] as const).map((o) => (
                <label key={o} className="flex items-center gap-2">
                  <input type="radio" name="book" checked={settings.bookPerspective === o} onChange={() => settings.set('bookPerspective', o)} className="accent-[var(--color-accent)]" />
                  {o === 'YES' ? 'Yes' : 'No'}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      </section>

      <section className="card p-5" aria-labelledby="data-title">
        <h2 id="data-title" className="mb-3 font-semibold">
          Data on this device
        </h2>
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <span className="text-muted">Recently viewed markets ({recentCount})</span>
          <Button size="sm" onClick={clearRecent} disabled={!recentCount}>
            Clear
          </Button>
        </div>
        {conn.mode !== 'server' && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 text-sm">
            <span className="text-muted">Reset the demo exchange (balance, orders and history in this browser)</span>
            <Button
              size="sm"
              variant="danger"
              onClick={async () => {
                if (!confirm('Reset the demo? This deletes your simulated balance, orders and history in this browser.')) return;
                await getRuntime().transport.reset?.();
                location.reload();
              }}
            >
              Reset demo
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
