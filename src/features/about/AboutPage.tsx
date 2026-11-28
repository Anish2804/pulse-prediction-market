import { useEffect } from 'react';
import { Link } from 'react-router';
import { FEE_SCHEDULE } from '@/engine/fees';

const VERIFIED: [string, string][] = [
  ['Binary YES/NO markets priced 1¢–99¢; winning shares pay $1, losing shares $0', 'yeno.market/about, guide.yeno.trade'],
  ['Central limit order book, peer-to-peer ("trading against other users, not the house")', 'yeno.market/about, guide'],
  ['Limit orders rest until filled or cancelled; market orders are entered as a dollar amount and are not cancellable', 'guide.yeno.trade'],
  ['Order size: min $4, max $50 per order', 'guide.yeno.trade'],
  ['Fee = shares × rate × price × (1 − price), at match time, rates by category (maker/taker)', 'yeno.market/terms'],
  ['Portfolio: Overview (value, all-time P&L, available USDC, promo credit), Open, Active (with Exit), Closed, Activity', 'guide.yeno.trade'],
  ['Markets resolve from pre-defined sources shown on a Resolution tab; void markets refund stakes', 'guide.yeno.trade'],
  ['Sections: Home, Live (in-play), Up/Down (short BTC/ETH rounds), Portfolio, Leaderboard (volume & profit)', 'yeno.market'],
  ['Collateral is USDC; built on Solana; wallet sign-in supported (Phantom and others)', 'yeno.market, guide'],
];

const PULSE: [string, string][] = [
  ['Matching engine, ledger and every rule not listed above', 'Independent design. YeNo’s internals are not public.'],
  ['One YES-priced book per market with mint/burn/transfer', 'Standard binary-market design; documented in ARCHITECTURE.md'],
  ['Selling an entire position is exempt from the $4 minimum', 'So small leftovers can always exit'],
  ['Self-trade prevention: cancel resting order', 'Common exchange practice'],
  ['5-minute Up/Down rounds; void on stale or switched price feed', 'YeNo does not publish round length or feed'],
  ['Exchange runs in a Web Worker with a WebSocket-style protocol', 'Lets the demo be fully functional with no backend to host'],
  ['Devnet memo receipts for trades', 'Demonstrates wallet signing and on-chain verification; not settlement'],
];

export default function AboutPage() {
  useEffect(() => {
    document.title = 'About · PULSE';
  }, []);
  return (
    <article className="mx-auto max-w-4xl space-y-8 px-4 pb-24 pt-6 text-sm leading-relaxed">
      <header>
        <h1 className="text-3xl font-bold tracking-tight">About PULSE</h1>
        <p className="mt-3 text-base text-muted">
          PULSE is a real-time prediction-market trading terminal built as an independent engineering project: market pages, a live order book, a trade ticket, and a portfolio, on top of a
          fully working simulated exchange. It was designed around the publicly documented YeNo product to show how those trader-facing surfaces can be fast, accessible and predictable.
        </p>
        <p className="mt-3 rounded-xl border border-warn/30 bg-warn/10 p-3 text-warn">
          Not affiliated with, endorsed by, or connected to YeNo. All trading is simulated with demo USDC. Non-crypto markets use fictional teams, places and companies.
        </p>
      </header>

      <section>
        <h2 className="mb-3 text-lg font-semibold">How it works</h2>
        <ol className="list-decimal space-y-2 pl-5 text-muted">
          <li>
            <b className="text-text">Exchange in a Web Worker.</b> A matching engine with an integer micro-USDC ledger runs off the main thread, so the UI thread only renders. Bots (market makers and
            takers) create continuous order flow.
          </li>
          <li>
            <b className="text-text">WebSocket-style protocol.</b> The UI talks to the worker using RPC plus channel subscriptions that send a snapshot followed by sequenced deltas. A missing sequence number
            triggers automatic snapshot recovery. Try it: open the System panel and drop 20% of messages, or go offline.
          </li>
          <li>
            <b className="text-text">Rendering budget.</b> Updates are batched once per animation frame; components subscribe to exactly the market they show; the chart updates without React re-renders; the
            heavy chart and Solana code are split into separate chunks.
          </li>
          <li>
            <b className="text-text">Real data where it matters.</b> BTC/ETH/SOL prices come from Coinbase’s public ticker (with a labelled simulated fallback) and drive crypto markets and Up/Down rounds.
          </li>
          <li>
            <b className="text-text">Wallet.</b> Any Wallet Standard Solana wallet can connect, sign in with a server-issued nonce, and record a Devnet memo receipt that the exchange verifies on-chain.
          </li>
        </ol>
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Verified from YeNo’s public pages</h2>
        <Table rows={VERIFIED} head={['Behaviour', 'Source']} />
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">PULSE design decisions</h2>
        <Table rows={PULSE} head={['Decision', 'Why']} />
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Fee schedule used</h2>
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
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
                  <td className="tabular px-4 py-2 text-right">{(v.takerBps / 10_000).toFixed(2)}</td>
                  <td className="tabular px-4 py-2 text-right">{(v.makerBps / 10_000).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-muted">
        Source code, architecture notes, test strategy and measured performance are in the{' '}
        <a className="font-semibold text-accent-fg underline underline-offset-2" href="https://github.com/Anish2804/pulse-prediction-market" target="_blank" rel="noreferrer">
          GitHub repository
        </a>
        . <Link to="/" className="font-semibold text-accent-fg underline underline-offset-2">Start trading →</Link>
      </p>
    </article>
  );
}

function Table({ rows, head }: { rows: [string, string][]; head: [string, string] }) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-line text-left text-[11px] uppercase tracking-wide text-faint">
          <tr>
            <th scope="col" className="px-4 py-2">{head[0]}</th>
            <th scope="col" className="px-4 py-2">{head[1]}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map(([a, b]) => (
            <tr key={a}>
              <td className="px-4 py-2.5">{a}</td>
              <td className="px-4 py-2.5 text-muted">{b}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
