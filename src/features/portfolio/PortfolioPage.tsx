import { memo, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import clsx from 'clsx';
import type { Activity, Order } from '@/engine/types';
import type { PortfolioSnapshot, PositionView } from '@/server/protocol';
import { useCancelAll, useCancelOrder, useDeposit, usePending, usePlaceOrder, usePortfolio, useReplaceOrder, newClientOrderId } from '@/client/queries';
import { MICRO_PER_USDC } from '@/engine/money';
import { Badge, Button, Dialog, EmptyState, ErrorState, LoadingBlock, Segmented } from '@/ui/primitives';
import { formatAvgCents, formatDateTime, formatPnl, formatRelative, formatShares, formatUsd } from '@/ui/format';
import { IconPortfolio, IconWallet } from '@/ui/icons';
import { ReceiptButton } from '@/features/wallet/ReceiptButton';

type Tab = 'open' | 'active' | 'closed' | 'history' | 'activity';

/**
 * Portfolio sections:
 *   Overview · Open (resting limit orders) · Active (matched shares, live P&L, Exit) · Closed · Activity
 * Everything here is pushed over the `account` channel, so fills and P&L update without polling.
 */
const TABS: Tab[] = ['open', 'active', 'closed', 'history', 'activity'];

export default function PortfolioPage() {
  const [params, setParams] = useSearchParams();
  const { pathname } = useLocation();
  const requested = params.get('tab') as Tab | null;
  // /activity is a deep link into the Activity tab.
  const tab: Tab = requested && TABS.includes(requested) ? requested : pathname.endsWith('/activity') ? 'activity' : 'active';
  const { data, isPending, isError, refetch } = usePortfolio();
  useEffect(() => {
    document.title = 'Portfolio · PULSE';
  }, []);

  if (isPending) return <div className="mx-auto max-w-6xl px-4 pt-6"><LoadingBlock rows={6} label="Loading portfolio" /></div>;
  if (isError) return <ErrorState title="Couldn't load your portfolio" onRetry={() => void refetch()} />;
  if (!data) {
    return (
      <div className="mx-auto max-w-lg px-4 pt-10">
        <div className="card">
          <EmptyState
            icon={<IconWallet className="size-6" />}
            title="Sign in to see your portfolio"
            body="This PULSE server is shared by many traders. Sign in with a Solana wallet to get a demo account and start trading."
            action={
              <Link to="/wallet" className="inline-flex h-10 items-center rounded-lg bg-accent-strong px-4 text-sm font-semibold text-white hover:bg-[#6240e0]">
                Sign in
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  const active = data.positions.filter((p) => p.bucket === 'ACTIVE');
  const closed = data.positions.filter((p) => p.bucket === 'CLOSED');
  const counts: Record<Tab, number> = { open: data.openOrders.length, active: active.length, closed: closed.length, history: data.orderHistory.length, activity: data.activity.length };

  return (
    <div className="mx-auto max-w-6xl px-4 pb-24 pt-5">
      <h1 className="mb-4 text-2xl font-bold">Portfolio</h1>
      <Overview data={data} />
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <Segmented
          role="tablist"
          label="Portfolio sections"
          value={tab}
          onChange={(v) => setParams({ tab: v }, { replace: true })}
          options={TABS.map((t) => ({
            value: t,
            label: (
              <span>
                {t[0]!.toUpperCase() + t.slice(1)} <span className="tabular text-faint">{counts[t]}</span>
              </span>
            ),
          }))}
        />
        {tab === 'open' && data.openOrders.length > 1 && <CancelAllButton />}
      </div>
      <div role="tabpanel" className="card mt-3 overflow-hidden">
        {tab === 'open' && <OpenOrders orders={data.openOrders} positions={data.positions} />}
        {tab === 'active' && <ActivePositions positions={active} />}
        {tab === 'closed' && <ClosedPositions positions={closed} />}
        {tab === 'history' && <OrderHistory orders={data.orderHistory} positions={data.positions} />}
        {tab === 'activity' && <ActivityFeed activity={data.activity} />}
      </div>
    </div>
  );
}

function Overview({ data }: { data: PortfolioSnapshot }) {
  const [depositOpen, setDepositOpen] = useState(false);
  const t = data.totals;
  const cards: { label: string; value: string; tone?: 'yes' | 'no'; hint?: string }[] = [
    { label: 'Total value', value: formatUsd(t.totalValueMicro), hint: 'Cash + locked + positions at mark' },
    { label: 'All-time P&L', value: formatPnl(t.allTimePnlMicro), tone: t.allTimePnlMicro >= 0 ? 'yes' : 'no', hint: `Realized ${formatPnl(t.realizedPnlMicro)} · Unrealized ${formatPnl(t.unrealizedPnlMicro)}` },
    { label: 'Available USDC', value: formatUsd(data.account.cashMicro), hint: 'Spendable now' },
    { label: 'Locked in orders', value: formatUsd(data.account.lockedMicro), hint: 'Reserved by open limit orders' },
    { label: 'Promo credit', value: formatUsd(data.account.promoMicro), hint: 'Display only in PULSE' },
  ];
  return (
    <section aria-label="Overview" className="grid grid-cols-2 gap-3 md:grid-cols-5">
      {cards.map((c) => (
        <div key={c.label} className="card p-4">
          <p className="text-xs text-muted">{c.label}</p>
          <p className={clsx('tabular mt-1 text-xl font-bold', c.tone === 'yes' && 'text-yes', c.tone === 'no' && 'text-no')}>{c.value}</p>
          {c.hint && <p className="mt-1 text-[11px] text-faint">{c.hint}</p>}
        </div>
      ))}
      <div className="col-span-2 flex items-center justify-between gap-3 rounded-xl border border-dashed border-line-strong p-3 md:col-span-5">
        <p className="text-sm text-muted">Demo account funded with simulated USDC. No real money is involved.</p>
        <Button size="sm" onClick={() => setDepositOpen(true)}>
          Add demo USDC
        </Button>
      </div>
      <DepositDialog open={depositOpen} onClose={() => setDepositOpen(false)} />
    </section>
  );
}

function DepositDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const deposit = useDeposit();
  return (
    <Dialog open={open} onClose={onClose} title="Add demo USDC" description="Simulated deposit of demo USDC. Minimum $5.">
      <div className="grid grid-cols-3 gap-2">
        {[25, 100, 500].map((v) => (
          <Button key={v} loading={deposit.isPending && deposit.variables === v * MICRO_PER_USDC} onClick={() => deposit.mutate(v * MICRO_PER_USDC, { onSuccess: onClose })}>
            ${v}
          </Button>
        ))}
      </div>
    </Dialog>
  );
}

function CancelAllButton() {
  const cancelAll = useCancelAll();
  return (
    <Button size="sm" variant="danger" loading={cancelAll.isPending} onClick={() => cancelAll.mutate(undefined)}>
      Cancel all
    </Button>
  );
}

function Table({ head, children, caption }: { head: string[]; children: React.ReactNode; caption: string }) {
  return (
    <div className="scrollbar-thin overflow-x-auto">
      <table className="w-full min-w-[640px] text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="border-b border-line text-left text-[11px] uppercase tracking-wide text-faint">
          <tr>
            {head.map((h, i) => (
              <th key={h} scope="col" className={clsx('px-4 py-2.5 font-medium', i > 0 && 'text-right')}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

function MarketLink({ slug, question }: { slug: string; question: string }) {
  return slug ? (
    <Link to={`/market/${slug}`} className="line-clamp-1 font-medium hover:text-accent-fg">
      {question}
    </Link>
  ) : (
    <span className="line-clamp-1 font-medium text-muted">{question}</span>
  );
}

function OpenOrders({ orders, positions }: { orders: Order[]; positions: PositionView[] }) {
  const cancel = useCancelOrder();
  const pending = usePending((s) => s.pending);
  const [editing, setEditing] = useState<Order | null>(null);
  const names = useMemo(() => new Map(positions.map((p) => [p.marketId, p])), [positions]);
  const submitting = Object.values(pending).filter((p) => p.state === 'submitting');
  if (!orders.length && !submitting.length) {
    return <EmptyState icon={<IconPortfolio className="size-6" />} title="No open orders" body="Limit orders that are waiting in the book show up here. Their USDC stays locked until they fill or you cancel." />;
  }
  return (
    <Table caption="Open orders" head={['Market', 'Order', 'Filled', 'Price', 'Reserved', '']}>
      {submitting.map((p) => (
        <tr key={p.clientOrderId} className="text-muted">
          <td className="px-4 py-3">Submitting…</td>
          <td className="px-4 py-3 text-right">
            {p.input.side} {p.input.outcome}
          </td>
          <td colSpan={4} />
        </tr>
      ))}
      {orders.map((o) => {
        const pos = names.get(o.marketId);
        return (
          <OrderRow key={o.id} o={o} question={pos?.question ?? o.marketId} slug={pos?.slug ?? ''} cancelling={Boolean(pending[`cancel:${o.id}`])} onCancel={() => cancel.mutate(o.id)} onEdit={() => setEditing(o)} />
        );
      })}
      <EditOrderDialog order={editing} onClose={() => setEditing(null)} />
    </Table>
  );
}

/**
 * Cancel/replace in one atomic exchange command: if the new order is rejected, the original
 * stays exactly where it was (including its place in the queue).
 */
function EditOrderDialog({ order, onClose }: { order: Order | null; onClose: () => void }) {
  const replace = useReplaceOrder();
  const [price, setPrice] = useState('');
  const [shares, setShares] = useState('');
  const key = useMemo(() => (order ? newClientOrderId() : ''), [order]);
  const [seen, setSeen] = useState<string | null>(null);
  if (order && order.id !== seen) {
    setSeen(order.id);
    setPrice(String(order.price));
    setShares(String(order.shares - order.filledShares));
  }
  if (!order) return <Dialog open={false} onClose={onClose} title="Edit order">{null}</Dialog>;
  const p = Number(price);
  const n = Number(shares);
  const valid = Number.isInteger(p) && p >= 1 && p <= 99 && Number.isInteger(n) && n > 0;
  const unchanged = p === order.price && n === order.shares - order.filledShares;
  return (
    <Dialog open onClose={onClose} title="Edit order" description={`${order.side === 'BUY' ? 'Buy' : 'Sell'} ${order.outcome} · ${order.filledShares} of ${order.shares} filled`}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || unchanged) return;
          replace.mutate({ orderId: order.id, clientOrderId: key, price: p, shares: n }, { onSuccess: onClose });
        }}
      >
        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs font-semibold text-muted">
            Price (¢)
            <input inputMode="numeric" value={price} onChange={(e) => setPrice(e.target.value.replace(/\D/g, '').slice(0, 2))} className="tabular mt-1 h-10 w-full rounded-lg border border-line bg-surface-2 px-3 text-base text-text outline-none focus:border-accent" />
          </label>
          <label className="text-xs font-semibold text-muted">
            Remaining shares
            <input inputMode="numeric" value={shares} onChange={(e) => setShares(e.target.value.replace(/\D/g, '').slice(0, 6))} className="tabular mt-1 h-10 w-full rounded-lg border border-line bg-surface-2 px-3 text-base text-text outline-none focus:border-accent" />
          </label>
        </div>
        <p className="text-xs text-muted">The replacement is a new order: it gets new time priority and may fill immediately if it crosses the book. If it is rejected, your original order is kept unchanged.</p>
        {!valid && <p role="alert" className="text-xs text-warn">Price must be 1–99¢ and shares a whole number above zero.</p>}
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={onClose}>Keep as is</Button>
          <Button type="submit" variant="primary" disabled={!valid || unchanged} loading={replace.isPending}>
            Replace order
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

const OrderRow = memo(function OrderRow({ o, question, slug, cancelling, onCancel, onEdit }: { o: Order; question: string; slug: string; cancelling: boolean; onCancel: () => void; onEdit: () => void }) {
  return (
    <tr className="cv-auto">
      <td className="max-w-xs px-4 py-3">
        <MarketLink slug={slug} question={question} />
        <span className="text-[11px] text-faint">{formatRelative(o.createdAt)}</span>
      </td>
      <td className={clsx('px-4 py-3 text-right font-semibold', o.outcome === 'YES' ? 'text-yes' : 'text-no')}>
        {o.side === 'BUY' ? 'Buy' : 'Sell'} {o.outcome === 'YES' ? 'Yes' : 'No'}
      </td>
      <td className="tabular px-4 py-3 text-right">
        {formatShares(o.filledShares)} / {formatShares(o.shares)} {o.status === 'PARTIAL' && <Badge tone="info">Partial</Badge>}
      </td>
      <td className="tabular px-4 py-3 text-right">{o.price}¢</td>
      <td className="tabular px-4 py-3 text-right text-muted">{o.side === 'BUY' ? formatUsd(o.reservedMicro) : `${formatShares(o.shares - o.filledShares)} sh`}</td>
      <td className="whitespace-nowrap px-4 py-3 text-right">
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`Edit order: ${o.side} ${o.outcome} at ${o.price} cents`}>
          Edit
        </Button>{' '}
        <Button size="sm" variant="danger" loading={cancelling} onClick={onCancel} aria-label={`Cancel order: ${o.side} ${o.outcome} at ${o.price} cents`}>
          Cancel
        </Button>
      </td>
    </tr>
  );
});

function ActivePositions({ positions }: { positions: PositionView[] }) {
  const [exiting, setExiting] = useState<PositionView | null>(null);
  const [detail, setDetail] = useState<PositionView | null>(null);
  if (!positions.length) {
    return (
      <EmptyState
        icon={<IconPortfolio className="size-6" />}
        title="No active positions"
        body="Buy Yes or No shares in any market to start. Matched shares show up here with live P&L."
        action={
          <Link to="/" className="text-sm font-semibold text-accent-fg hover:underline">
            Browse markets
          </Link>
        }
      />
    );
  }
  return (
    <>
      <Table caption="Active positions" head={['Market', 'Outcome', 'Shares', 'Avg → Mark', 'Value', 'P&L', '']}>
        {positions.map((p) => (
          <PositionRow key={`${p.marketId}|${p.outcome}`} p={p} onExit={() => setExiting(p)} onDetails={() => setDetail(p)} />
        ))}
      </Table>
      <ExitDialog position={exiting} onClose={() => setExiting(null)} />
      <PositionDetail position={detail} onClose={() => setDetail(null)} />
    </>
  );
}

const PositionRow = memo(function PositionRow({ p, onExit, onDetails }: { p: PositionView; onExit: () => void; onDetails: () => void }) {
  const pnl = p.unrealizedPnlMicro;
  const pct = p.costMicro > 0 ? (pnl / p.costMicro) * 100 : 0;
  return (
    <tr className="cv-auto">
      <td className="max-w-xs px-4 py-3">
        <MarketLink slug={p.slug} question={p.question} />
        {p.marketStatus !== 'OPEN' && <span className="text-[11px] text-warn">Awaiting resolution</span>}
      </td>
      <td className={clsx('px-4 py-3 text-right font-semibold', p.outcome === 'YES' ? 'text-yes' : 'text-no')}>{p.outcomeLabel}</td>
      <td className="tabular px-4 py-3 text-right">
        {formatShares(p.heldShares)}
        {p.lockedShares > 0 && <span className="block text-[11px] text-faint">{formatShares(p.lockedShares)} in sell orders</span>}
      </td>
      <td className="tabular px-4 py-3 text-right">
        {formatAvgCents(p.avgPriceCents)} → {p.markPrice}¢
      </td>
      <td className="tabular px-4 py-3 text-right">{formatUsd(p.valueMicro)}</td>
      <td className={clsx('tabular px-4 py-3 text-right font-semibold', pnl >= 0 ? 'text-yes' : 'text-no')}>
        {formatPnl(pnl)} <span className="block text-[11px] font-normal">{pct >= 0 ? '+' : ''}{pct.toFixed(1)}%</span>
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-right">
        <Button size="sm" variant="ghost" onClick={onDetails} aria-label={`Details for ${p.outcomeLabel} position in ${p.question}`}>
          Details
        </Button>{' '}
        <Button size="sm" onClick={onExit} disabled={p.marketStatus !== 'OPEN' || p.shares === 0} aria-label={`Exit ${p.outcomeLabel} position in ${p.question}`}>
          Exit
        </Button>
      </td>
    </tr>
  );
});

/**
 * "Exit anytime": sell the available position at market, with a slippage guard.
 * A fresh idempotency key is generated each time the dialog opens for a position, so retrying
 * the same click is safe but a later, deliberate exit is a new order.
 */
function ExitDialog({ position: p, onClose }: { position: PositionView | null; onClose: () => void }) {
  const place = usePlaceOrder();
  const key = useMemo(() => (p ? newClientOrderId() : ''), [p]);
  if (!p) return <Dialog open={false} onClose={onClose} title="Exit position">{null}</Dialog>;
  // Respect the $50 per-order maximum: large positions exit in parts.
  const maxShares = p.markPrice > 0 ? Math.floor((50 * 100) / p.markPrice) : p.shares;
  const sellShares = Math.min(p.shares, maxShares);
  const partial = sellShares < p.shares;
  const proceeds = sellShares * p.markPrice * 10_000;
  return (
    <Dialog open onClose={onClose} title="Exit position" description={p.question}>
      <p className="text-sm text-muted">
        Sell {partial ? `${formatShares(sellShares)} of ${formatShares(p.shares)}` : `all ${formatShares(p.shares)}`} {p.outcomeLabel} shares at market. Estimated proceeds before fees:{' '}
        <span className="tabular text-text">{formatUsd(proceeds)}</span>.
        {partial && ' Orders are capped at $50, so exit the rest in another order.'} Fills stop 5¢ below the current price to protect you from a thin book.
      </p>
      <div className="mt-5 grid grid-cols-2 gap-2">
        <Button onClick={onClose}>Keep position</Button>
        <Button
          variant="danger"
          loading={place.isPending}
          onClick={() =>
            place.mutate(
              { clientOrderId: key, marketId: p.marketId, outcome: p.outcome, side: 'SELL', type: 'MARKET', shares: sellShares, price: Math.max(1, p.markPrice - 5) },
              { onSettled: onClose },
            )
          }
        >
          {partial ? `Sell ${formatShares(sellShares)}` : 'Sell all'}
        </Button>
      </div>
    </Dialog>
  );
}

/** Everything about one position: cost basis, marks, both kinds of P&L, fees, and its fills. */
function PositionDetail({ position: p, onClose }: { position: PositionView | null; onClose: () => void }) {
  const { data: activity } = usePortfolio((s) => s.activity);
  if (!p) return <Dialog open={false} onClose={onClose} title="Position">{null}</Dialog>;
  const fills = (activity ?? []).filter((a) => a.marketId === p.marketId && (a.kind === 'ORDER_FILLED' || a.kind === 'ORDER_PARTIAL') && a.text.includes(` ${p.outcome} `));
  const rows: [string, string, string?][] = [
    ['Shares held', formatShares(p.heldShares)],
    ['Reserved by sell orders', formatShares(p.lockedShares)],
    ['Average entry', formatAvgCents(p.avgPriceCents)],
    ['Cost basis', formatUsd(p.costMicro)],
    ['Mark price', `${p.markPrice}¢`, 'Midpoint when the spread is ≤ 10¢, otherwise the last trade'],
    ['Market value', formatUsd(p.valueMicro)],
    ['Unrealized P&L', formatPnl(p.unrealizedPnlMicro)],
    ['Realized P&L (incl. fees)', formatPnl(p.realizedPnlMicro)],
    ['Fees paid', formatUsd(p.feesPaidMicro)],
    ['Payout if correct', formatUsd(p.heldShares * 1_000_000)],
  ];
  return (
    <Dialog open onClose={onClose} title={`${p.outcomeLabel} position`} description={p.question} wide>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {rows.map(([k, v, title]) => (
          <div key={k} className="flex justify-between gap-3 border-b border-line/60 py-1">
            <dt className="text-muted" title={title}>
              {k}
            </dt>
            <dd className="tabular font-medium">{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-muted">Fills</h3>
      {fills.length === 0 ? (
        <p className="text-sm text-muted">No fills in recent activity.</p>
      ) : (
        <ul className="max-h-48 divide-y divide-line overflow-y-auto text-sm">
          {fills.map((a) => (
            <li key={a.id} className="flex justify-between gap-3 py-1.5">
              <span className="text-muted">{a.text}</span>
              <time className="tabular text-xs text-faint">{formatDateTime(a.ts)}</time>
            </li>
          ))}
        </ul>
      )}
      {p.slug && (
        <Link to={`/market/${p.slug}`} onClick={onClose} className="mt-4 inline-block text-sm font-semibold text-accent-fg hover:underline">
          Open market →
        </Link>
      )}
    </Dialog>
  );
}

/** Finished orders (filled, cancelled, IOC remainders) with what actually executed. */
function OrderHistory({ orders, positions }: { orders: Order[]; positions: PositionView[] }) {
  const names = useMemo(() => new Map(positions.map((p) => [p.marketId, p])), [positions]);
  if (!orders.length) return <EmptyState title="No order history yet" body="Filled and cancelled orders appear here with what executed and what it cost." />;
  return (
    <Table caption="Order history" head={['Market', 'Order', 'Type', 'Filled', 'Spent / fees', 'Status']}>
      {orders.map((o) => {
        const pos = names.get(o.marketId);
        return (
          <tr key={o.id} className="cv-auto">
            <td className="max-w-xs px-4 py-3">
              <MarketLink slug={pos?.slug ?? ''} question={pos?.question ?? o.marketId} />
              <span className="text-[11px] text-faint">{formatDateTime(o.updatedAt)}</span>
            </td>
            <td className={clsx('px-4 py-3 text-right font-semibold', o.outcome === 'YES' ? 'text-yes' : 'text-no')}>
              {o.side === 'BUY' ? 'Buy' : 'Sell'} {o.outcome === 'YES' ? 'Yes' : 'No'}
            </td>
            <td className="px-4 py-3 text-right text-muted">{o.type === 'LIMIT' ? `Limit ${o.price}¢` : 'Market'}</td>
            <td className="tabular px-4 py-3 text-right">
              {formatShares(o.filledShares)}
              {o.type === 'LIMIT' && ` / ${formatShares(o.shares)}`}
            </td>
            <td className="tabular px-4 py-3 text-right text-muted">{formatUsd(o.spentMicro)}</td>
            <td className="px-4 py-3 text-right">
              <Badge tone={o.status === 'FILLED' ? 'yes' : o.filledShares > 0 ? 'info' : 'neutral'}>
                {o.status === 'FILLED' ? 'Filled' : o.filledShares > 0 ? 'Partly filled' : (o.cancelReason ?? o.status).toLowerCase().replace('_', ' ')}
              </Badge>
            </td>
          </tr>
        );
      })}
    </Table>
  );
}

function ClosedPositions({ positions }: { positions: PositionView[] }) {
  if (!positions.length) return <EmptyState title="No closed positions yet" body="Positions you exit, and markets that resolve or void, end up here with their final P&L." />;
  return (
    <Table caption="Closed positions" head={['Market', 'Outcome', 'Result', 'Fees', 'Realized P&L']}>
      {positions.map((p) => (
        <tr key={`${p.marketId}|${p.outcome}`} className="cv-auto">
          <td className="max-w-xs px-4 py-3">
            <MarketLink slug={p.slug} question={p.question} />
            <span className="text-[11px] text-faint">{formatDateTime(p.updatedAt)}</span>
          </td>
          <td className={clsx('px-4 py-3 text-right font-semibold', p.outcome === 'YES' ? 'text-yes' : 'text-no')}>{p.outcomeLabel}</td>
          <td className="px-4 py-3 text-right">
            {p.settled ? (
              p.settled.outcome === 'VOID' ? <Badge tone="warn">Void · refunded</Badge> : p.settled.outcome === p.outcome ? <Badge tone="yes">Won</Badge> : <Badge tone="no">Lost</Badge>
            ) : (
              <Badge>Exited</Badge>
            )}
          </td>
          <td className="tabular px-4 py-3 text-right text-muted">{formatUsd(p.feesPaidMicro)}</td>
          <td className={clsx('tabular px-4 py-3 text-right font-semibold', p.realizedPnlMicro >= 0 ? 'text-yes' : 'text-no')}>{formatPnl(p.realizedPnlMicro)}</td>
        </tr>
      ))}
    </Table>
  );
}

const ACTIVITY_LABEL: Record<Activity['kind'], string> = {
  ORDER_PLACED: 'Order placed',
  ORDER_FILLED: 'Filled',
  ORDER_PARTIAL: 'Partial fill',
  ORDER_CANCELLED: 'Cancelled',
  ORDER_REJECTED: 'Rejected',
  SETTLED_WIN: 'Won',
  SETTLED_LOSS: 'Lost',
  VOID_REFUND: 'Refund',
  DEPOSIT: 'Deposit',
  RECEIPT_RECORDED: 'Receipt',
};

function ActivityFeed({ activity }: { activity: Activity[] }) {
  if (!activity.length) return <EmptyState title="No activity yet" />;
  return (
    <ol className="divide-y divide-line" aria-label="Activity, newest first">
      {activity.map((a) => (
        <li key={a.id} className="cv-auto flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-sm">
          <Badge tone={a.kind === 'SETTLED_WIN' || a.kind === 'ORDER_FILLED' ? 'yes' : a.kind === 'SETTLED_LOSS' ? 'no' : a.kind === 'VOID_REFUND' ? 'warn' : a.kind === 'RECEIPT_RECORDED' ? 'accent' : 'neutral'}>{ACTIVITY_LABEL[a.kind]}</Badge>
          <span className="min-w-0 flex-1 text-muted">{a.text}</span>
          {a.amountMicro !== undefined && <span className="tabular font-semibold">{formatUsd(a.amountMicro)}</span>}
          {a.tradeId && (a.kind === 'ORDER_FILLED' || a.kind === 'ORDER_PARTIAL') && <ReceiptButton tradeId={a.tradeId} />}
          <time className="tabular text-xs text-faint" dateTime={new Date(a.ts).toISOString()}>
            {formatDateTime(a.ts)}
          </time>
        </li>
      ))}
    </ol>
  );
}
