import { useEffect } from 'react';
import { Link } from 'react-router';
import { FEE_SCHEDULE } from '@/engine/fees';
import { getServerUrl } from '@/client/mode';

const RULES: [string, string][] = [
  ['Shares and payout', 'Every market is a YES/NO question. Prices run from 1¢ to 99¢; a winning share pays $1.00 and a losing share $0.'],
  ['Order book', 'One central limit order book per market, matched by price, then time. Trades execute at the resting order’s price.'],
  ['Limit orders', 'Rest in the book until filled, cancelled, or replaced. Their USDC (or shares) stay reserved until then.'],
  ['Market orders', 'Entered as a dollar amount (buy) or shares (sell), fill immediately, never rest, and stop at your slippage limit.'],
  ['Order size', '$4 minimum and $50 maximum per order. Selling an entire position is always allowed, even below $4.'],
  ['Fees', 'shares × rate × price × (1 − price), charged when an order matches, at maker or taker rates by category.'],
  ['Resolution', 'Each market lists its source, rules and edge cases. Void markets refund every holder’s stake.'],
];

export default function AboutPage() {
  useEffect(() => {
    document.title = 'About · PULSE';
  }, []);
  const server = getServerUrl();
  return (
    <article className="mx-auto max-w-4xl space-y-8 px-4 pb-24 pt-6 text-sm leading-relaxed">
      <header>
        <h1 className="text-3xl font-bold tracking-tight">About PULSE</h1>
        <p className="mt-3 text-base text-muted">
          PULSE is a real-time prediction-market trading terminal: market discovery, market pages with a live order book and depth, a trade ticket that previews execution before you commit,
          and a portfolio with live P&amp;L. It is engineered to stay fast, accessible and predictable while prices change many times a second.
        </p>
        <p className="mt-3 rounded-xl border border-warn/30 bg-warn/10 p-3 text-warn">
          All trading is simulated with demo USDC; no real money moves and nothing settles on-chain. Liquidity comes from labelled market-making bots. Non-crypto markets use fictional teams,
          places and companies.
        </p>
      </header>

      <section>
        <h2 className="mb-3 text-lg font-semibold">How this instance runs</h2>
        {server ? (
          <p className="text-muted">
            <b className="text-text">Server mode.</b> This app is connected to a PULSE server at <code className="text-text">{server}</code>. All signed-in users share one exchange: orders match
            against each other and against the bots, and balances are stored in PostgreSQL.
          </p>
        ) : (
          <p className="text-muted">
            <b className="text-text">Demo mode.</b> The exchange runs inside your browser (in a Web Worker) and saves to this browser only. You trade against bots, not other people. The same
            exchange also runs as a shared multi-user server; see the repository’s deployment guide.
          </p>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">How it works</h2>
        <ol className="list-decimal space-y-2 pl-5 text-muted">
          <li>
            <b className="text-text">One engine, two hosts.</b> The same TypeScript matching engine and integer micro-USDC ledger runs in a Web Worker (demo) or a Node server (multi-user).
          </li>
          <li>
            <b className="text-text">Snapshots and sequenced deltas.</b> Every live stream starts with a snapshot, followed by numbered changes. A missing number triggers an automatic resync, so the
            screen can’t drift from the exchange. Try the System panel: drop 20% of messages, or go offline.
          </li>
          <li>
            <b className="text-text">Rendering budget.</b> Updates are coalesced on the exchange side, applied once per frame, and delivered to the exact component that shows them.
          </li>
          <li>
            <b className="text-text">Real prices where it matters.</b> BTC, ETH and SOL come from Coinbase’s public ticker (with a labelled simulated fallback) and drive crypto markets and 5-minute
            Up/Down rounds.
          </li>
          <li>
            <b className="text-text">Wallet sign-in.</b> Any Wallet Standard Solana wallet can sign in with a one-time challenge. Optional Devnet memo receipts attest to a trade record; they are
            not settlement.
          </li>
        </ol>
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Trading rules</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Trading rules</caption>
            <tbody className="divide-y divide-line">
              {RULES.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row" className="w-40 px-4 py-2.5 text-left font-semibold">
                    {k}
                  </th>
                  <td className="px-4 py-2.5 text-muted">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Fee schedule</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Fee rates by category</caption>
            <thead className="border-b border-line text-left text-[11px] uppercase tracking-wide text-faint">
              <tr>
                <th scope="col" className="px-4 py-2">Category</th>
                <th scope="col" className="px-4 py-2 text-right">Taker</th>
                <th scope="col" className="px-4 py-2 text-right">Maker</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {Object.entries(FEE_SCHEDULE).map(([k, v]) => (
                <tr key={k}>
                  <td className="px-4 py-2">{k}</td>
                  <td className="tabular px-4 py-2 text-right">{(v.takerBps / 100).toFixed(0)}%</td>
                  <td className="tabular px-4 py-2 text-right">{(v.makerBps / 100).toFixed(0)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-muted">
        Source code, architecture, the financial invariants, test strategy and measured performance are in the{' '}
        <a className="font-semibold text-accent-fg underline underline-offset-2" href="https://github.com/Anish2804/pulse-prediction-market" target="_blank" rel="noreferrer">
          GitHub repository
        </a>
        .{' '}
        <Link to="/" className="font-semibold text-accent-fg underline underline-offset-2">
          Start trading →
        </Link>
      </p>
    </article>
  );
}
