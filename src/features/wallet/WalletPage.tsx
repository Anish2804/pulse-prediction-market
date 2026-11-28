import { useEffect } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Badge, Button, EmptyState, LoadingBlock } from '@/ui/primitives';
import { IconCopy, IconExternal, IconRefresh, IconShield, IconWallet } from '@/ui/icons';
import { formatDateTime, shortAddress } from '@/ui/format';
import { toast } from '@/ui/toast';
import { explorerAddress, explorerTx, useWallet } from './wallet';
import { getDevnetBalance, requestAirdrop } from './solana';
import { useReceipts } from './ReceiptButton';

export default function WalletPage() {
  const { wallets, wallet, account, session, status, error, connect, signIn, disconnect } = useWallet();
  useEffect(() => {
    document.title = 'Wallet · PULSE';
  }, []);

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 pb-24 pt-5">
      <header>
        <h1 className="text-2xl font-bold">Wallet</h1>
        <p className="mt-1 text-sm text-muted">Connect a Solana wallet to sign in and record verifiable trade receipts on Devnet. Trading itself uses your simulated demo balance.</p>
      </header>

      <section className="card p-5" aria-labelledby="connect-title">
        <h2 id="connect-title" className="mb-3 font-semibold">
          1 · Connect
        </h2>
        {account ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              {wallet?.icon && <img src={wallet.icon} alt="" className="size-8 rounded-lg" />}
              <div>
                <p className="font-semibold">{wallet?.name}</p>
                <p className="tabular text-sm text-muted">
                  {shortAddress(account.address)}{' '}
                  <button
                    type="button"
                    className="ml-1 inline-flex align-middle text-faint hover:text-text"
                    aria-label="Copy address"
                    onClick={() => void navigator.clipboard?.writeText(account.address).then(() => toast({ kind: 'info', title: 'Address copied' }))}
                  >
                    <IconCopy className="size-3.5" />
                  </button>
                  <a href={explorerAddress(account.address)} target="_blank" rel="noreferrer" className="ml-1 inline-flex align-middle text-faint hover:text-text" aria-label="View on Solana Explorer (Devnet)">
                    <IconExternal className="size-3.5" />
                  </a>
                </p>
              </div>
            </div>
            <Button variant="ghost" onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </div>
        ) : wallets.length === 0 ? (
          <EmptyState
            icon={<IconWallet className="size-6" />}
            title="No Solana wallet detected"
            body={
              <>
                Install a Wallet Standard wallet such as{' '}
                <a className="text-accent-fg underline underline-offset-2" href="https://phantom.com/download" target="_blank" rel="noreferrer">
                  Phantom
                </a>
                , then reload. Switch it to Devnet (Phantom: Settings → Developer settings → Testnet mode).
              </>
            }
          />
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {wallets.map((w) => (
              <li key={w.name}>
                <button
                  type="button"
                  onClick={() => void connect(w)}
                  disabled={status === 'connecting'}
                  className="flex w-full items-center gap-3 rounded-lg border border-line bg-surface-2 p-3 text-left font-semibold hover:border-accent disabled:opacity-60"
                >
                  {w.icon && <img src={w.icon} alt="" className="size-7 rounded-md" />}
                  {w.name}
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p role="alert" className="mt-3 text-sm text-warn">
            {error}
          </p>
        )}
      </section>

      <section className="card p-5" aria-labelledby="signin-title">
        <h2 id="signin-title" className="mb-1 font-semibold">
          2 · Sign in with Solana
        </h2>
        <p className="mb-3 text-sm text-muted">The exchange issues a one-time challenge (expires in 5 minutes). Your wallet signs the text. Nothing is sent on-chain and it costs nothing.</p>
        {session ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone="yes">Signed in</Badge>
            <span className="text-muted">Session valid until {formatDateTime(session.expiresAt)}</span>
          </div>
        ) : (
          <Button variant="primary" disabled={!account} loading={status === 'signing'} onClick={() => void signIn()}>
            <IconShield className="size-4" /> Sign message
          </Button>
        )}
      </section>

      {account && <DevnetBalance address={account.address} />}
      <ReceiptsList />

      <aside className="rounded-xl border border-dashed border-line-strong p-4 text-xs text-muted">
        <p className="font-semibold text-text">What a receipt is (and isn’t)</p>
        <p className="mt-1">
          A receipt is a Devnet transaction signed by your wallet that contains a memo committing to the SHA-256 hash of one of your simulated trades. PULSE verifies the transaction on-chain
          (confirmed, signed by you, Memo program, exact memo text) and rejects duplicates. It proves you attested to the trade record; it is <b>not</b> on-chain settlement, and no value moves.
        </p>
      </aside>
    </div>
  );
}

function DevnetBalance({ address }: { address: string }) {
  const balance = useQuery({ queryKey: ['devnet-balance', address], queryFn: () => getDevnetBalance(address), refetchInterval: 20_000, retry: 1 });
  const airdrop = useMutation({
    mutationFn: () => requestAirdrop(address),
    onSuccess: () => {
      toast({ kind: 'success', title: 'Airdrop requested', body: '1 Devnet SOL is on its way.' });
      setTimeout(() => void balance.refetch(), 4000);
    },
    onError: () => toast({ kind: 'error', title: 'Airdrop unavailable', body: 'The public Devnet faucet is rate-limited. Use faucet.solana.com instead.' }),
  });
  const sol = balance.data !== undefined ? Number(balance.data) / 1e9 : undefined;
  return (
    <section className="card p-5" aria-labelledby="balance-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="balance-title" className="text-sm text-muted">
            Devnet balance
          </h2>
          <p className="tabular text-2xl font-bold">{balance.isPending ? '…' : balance.isError ? 'Unavailable' : `${sol!.toFixed(4)} SOL`}</p>
          <p className="text-[11px] text-faint">Needed only to pay the tiny Devnet fee for receipts.</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => void balance.refetch()} aria-label="Refresh balance">
            <IconRefresh className="size-4" />
          </Button>
          <Button size="sm" loading={airdrop.isPending} onClick={() => airdrop.mutate()}>
            Request airdrop
          </Button>
          <a className="inline-flex h-8 items-center rounded-lg px-3 text-xs font-semibold text-accent-fg hover:bg-surface-2" href="https://faucet.solana.com" target="_blank" rel="noreferrer">
            Faucet ↗
          </a>
        </div>
      </div>
    </section>
  );
}

function ReceiptsList() {
  const { data, isPending } = useReceipts();
  return (
    <section className="card p-5" aria-labelledby="receipts-title">
      <h2 id="receipts-title" className="mb-3 font-semibold">
        On-chain receipts
      </h2>
      {isPending ? (
        <LoadingBlock rows={2} />
      ) : !data?.length ? (
        <EmptyState title="No receipts yet" body="After a fill, use “Record on Devnet” on the market page or in Portfolio → Activity." />
      ) : (
        <ul className="divide-y divide-line text-sm">
          {data.map((r) => (
            <li key={r.tradeId} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <span className="tabular text-muted">
                Trade {r.tradeId} · sha256 {r.tradeHash.slice(0, 10)}…
              </span>
              <span className="flex items-center gap-2">
                <Badge tone={r.status === 'VERIFIED' ? 'yes' : r.status === 'FAILED' ? 'no' : 'warn'}>{r.status.toLowerCase()}</Badge>
                <a href={explorerTx(r.signature)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-accent-fg hover:underline">
                  Explorer <IconExternal className="size-3" />
                </a>
              </span>
              {r.error && r.status !== 'VERIFIED' && <p className="w-full text-xs text-faint">{r.error}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
