import { useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { FEE_SCHEDULE } from '@/engine/fees';
import { MICRO_PER_USDC, type Micro } from '@/engine/money';
import { FEE_CATEGORY_FOR, type Market, type Outcome, type PlaceOrderInput, type Side } from '@/engine/types';
import { useBook, useConnection } from '@/client/live';
import { newClientOrderId, usePlaceOrder, usePortfolio } from '@/client/queries';
import { ClientRpcError } from '@/client/exchangeClient';
import { Button, Dialog, Segmented } from '@/ui/primitives';
import { formatAvgCents, formatShares, formatUsd } from '@/ui/format';
import { useHotkeys, useSettings } from '@/ui/hooks';
import { IconAlert } from '@/ui/icons';
import { quoteOrder, type Quote } from './quote';

type OrderKind = 'MARKET' | 'LIMIT';

export interface TradeTicketProps {
  market: Market;
  initialOutcome?: Outcome;
  initialSide?: Side;
  /** Pre-fill a limit price (e.g. clicked from the order book). */
  limitPreset?: { price: number; outcome: Outcome; side: Side; nonce: number } | undefined;
  compact?: boolean;
  onDone?: () => void;
  hotkeys?: boolean;
}

const AMOUNT_CHIPS = [5, 10, 25, 50];

/**
 * Trade ticket: Buy/Sell × Yes/No × Market/Limit, with a live preview from the order book.
 *
 * State that must not surprise people:
 *  - The preview recomputes from the live book every frame it changes, so what you see is what
 *    the engine would do now.
 *  - Market orders carry a slippage guard (worst acceptable price). If the book moves past it
 *    between preview and execution, the engine rejects with PRICE_MOVED instead of filling worse.
 *  - Each submission has an idempotency key; retrying after a timeout reuses it, so a lost
 *    response can never turn into two orders.
 *  - Trading is disabled (with an explanation) while disconnected or once the market closes.
 */
export function TradeTicket({ market, initialOutcome = 'YES', initialSide = 'BUY', limitPreset, compact, onDone, hotkeys }: TradeTicketProps) {
  const [side, setSide] = useState<Side>(initialSide);
  const [outcome, setOutcome] = useState<Outcome>(initialOutcome);
  const [kind, setKind] = useState<OrderKind>('MARKET');
  const [amount, setAmount] = useState('10');
  const [shares, setShares] = useState('');
  const [price, setPrice] = useState('');
  const [confirming, setConfirming] = useState<{ input: PlaceOrderInput; quote: Quote } | null>(null);
  const idemKey = useRef(newClientOrderId());
  const amountRef = useRef<HTMLInputElement>(null);
  const formId = useId();

  const book = useBook(market.id);
  const conn = useConnection();
  const { data: cash } = usePortfolio((p) => p.account.cashMicro);
  const { data: held } = usePortfolio((p) => {
    const pos = p.positions.find((x) => x.marketId === market.id && x.outcome === outcome && x.bucket === 'ACTIVE');
    return pos?.shares ?? 0;
  });
  const settings = useSettings();
  const place = usePlaceOrder();
  const rates = FEE_SCHEDULE[FEE_CATEGORY_FOR[market.category]];

  // Order-book click → limit order pre-fill. Adjusting state during render (keyed by the preset's
  // nonce) avoids an extra effect-driven render pass.
  const [presetSeen, setPresetSeen] = useState<number | undefined>(undefined);
  if (limitPreset && limitPreset.nonce !== presetSeen) {
    setPresetSeen(limitPreset.nonce);
    setKind('LIMIT');
    setSide(limitPreset.side);
    setOutcome(limitPreset.outcome);
    setPrice(String(limitPreset.price));
  }

  useHotkeys(
    {
      b: () => setSide('BUY'),
      s: () => setSide('SELL'),
      y: () => setOutcome('YES'),
      n: () => setOutcome('NO'),
      m: () => setKind('MARKET'),
      l: () => setKind('LIMIT'),
      a: () => amountRef.current?.focus(),
    },
    Boolean(hotkeys),
  );

  const bestFor = (o: Outcome, s: Side) => {
    const takeAsks = (o === 'YES') === (s === 'BUY');
    const lvl = takeAsks ? book.asks[0] : book.bids[0];
    if (!lvl) return undefined;
    return o === 'YES' ? lvl.price : 100 - lvl.price;
  };

  const parsedShares = shares === '' ? undefined : Number(shares);
  const parsedPrice = price === '' ? undefined : Number(price);
  const parsedAmount = amount === '' ? undefined : Math.round(Number(amount) * 100) * 10_000;
  const best = bestFor(outcome, side);
  const guard =
    kind === 'MARKET' && best !== undefined
      ? side === 'BUY'
        ? Math.min(99, best + settings.slippageCents)
        : Math.max(1, best - settings.slippageCents)
      : undefined;

  const quote = useMemo(
    () =>
      quoteOrder({
        bids: book.bids,
        asks: book.asks,
        outcome,
        side,
        type: kind,
        price: kind === 'LIMIT' ? parsedPrice : guard,
        shares: kind === 'MARKET' && side === 'BUY' ? undefined : parsedShares,
        amountMicro: kind === 'MARKET' && side === 'BUY' ? parsedAmount : undefined,
        takerBps: rates.takerBps,
        makerBps: rates.makerBps,
        available: held ?? 0,
        ...(typeof cash === 'number' ? { cashMicro: cash } : {}),
      }),
    [book, outcome, side, kind, parsedPrice, guard, parsedShares, parsedAmount, rates, held, cash],
  );

  const open = market.status === 'OPEN';
  const offline = conn.state !== 'online';
  const signedOut = cash === null; // server mode, not signed in
  const blocked = !open
    ? 'Trading is closed for this market.'
    : offline
      ? 'Reconnecting to the exchange. Trading is paused.'
      : signedOut
        ? 'Sign in with your wallet to trade.'
        : undefined;
  const errors = blocked ? [blocked] : quote.errors;
  const canSubmit = !blocked && errors.length === 0 && !place.isPending;
  const label = outcome === 'YES' ? market.yesLabel : market.noLabel;

  const buildInput = (): PlaceOrderInput => {
    const base = { clientOrderId: idemKey.current, marketId: market.id, outcome, side };
    if (kind === 'LIMIT') return { ...base, type: 'LIMIT', price: parsedPrice!, shares: parsedShares! };
    if (side === 'BUY') return { ...base, type: 'MARKET', amountMicro: parsedAmount!, ...(guard !== undefined ? { price: guard } : {}) };
    return { ...base, type: 'MARKET', shares: parsedShares!, ...(guard !== undefined ? { price: guard } : {}) };
  };

  const submit = (input: PlaceOrderInput) => {
    place.mutate(input, {
      onSuccess: () => {
        idemKey.current = newClientOrderId(); // next submission is a new order
        setConfirming(null);
        if (kind === 'MARKET' && side === 'SELL') setShares('');
        onDone?.();
      },
      onError: (e) => {
        // Keep the same key after transport failures (the order may have reached the exchange);
        // a business rejection means nothing was created, so a fresh key is fine either way.
        if (!(e instanceof ClientRpcError) || (e.code !== 'TIMEOUT' && e.code !== 'DISCONNECTED')) idemKey.current = newClientOrderId();
        setConfirming(null);
      },
    });
  };

  const onSubmit = () => {
    if (!canSubmit) return;
    const input = buildInput();
    if (settings.confirmOrders) setConfirming({ input, quote });
    else submit(input);
  };

  const sideOptions = [
    { value: 'BUY' as const, label: 'Buy' },
    { value: 'SELL' as const, label: 'Sell' },
  ];

  return (
    <section aria-labelledby={`${formId}-title`} className={clsx(!compact && 'card p-4')}>
      <h2 id={`${formId}-title`} className="sr-only">
        Trade {market.question}
      </h2>
      <div className="flex items-center justify-between gap-2">
        <Segmented label="Order side" value={side} onChange={setSide} options={sideOptions} />
        <Segmented
          size="sm"
          label="Order type"
          value={kind}
          onChange={setKind}
          options={[
            { value: 'MARKET', label: 'Market' },
            { value: 'LIMIT', label: 'Limit' },
          ]}
        />
      </div>

      <div role="radiogroup" aria-label="Outcome" className="mt-3 grid grid-cols-2 gap-2">
        {(['YES', 'NO'] as const).map((o) => {
          const active = o === outcome;
          const p = bestFor(o, side);
          const name = o === 'YES' ? market.yesLabel : market.noLabel;
          return (
            <button
              key={o}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setOutcome(o)}
              className={clsx(
                'flex h-12 items-center justify-between rounded-lg border px-3 font-semibold transition-colors',
                o === 'YES'
                  ? active
                    ? 'border-yes bg-yes-dim text-yes'
                    : 'border-line bg-surface-2 text-muted hover:text-yes'
                  : active
                    ? 'border-no bg-no-dim text-no'
                    : 'border-line bg-surface-2 text-muted hover:text-no',
              )}
            >
              <span>{name}</span>
              <span className="tabular">{p !== undefined ? `${p}¢` : '—'}</span>
            </button>
          );
        })}
      </div>

      <form
        className="mt-4 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        noValidate
      >
        {kind === 'MARKET' && side === 'BUY' ? (
          <div>
            <Field label="Amount" hint={typeof cash === 'number' ? `Balance ${formatUsd(cash)}` : undefined} id={`${formId}-amount`}>
              <div className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">$</span>
                <input
                  ref={amountRef}
                  id={`${formId}-amount`}
                  inputMode="decimal"
                  autoComplete="off"
                  value={amount}
                  onChange={(e) => setAmount(sanitizeDecimal(e.target.value))}
                  className="tabular h-11 w-full rounded-lg border border-line bg-surface-2 pl-7 pr-3 text-lg font-semibold outline-none focus:border-accent"
                  aria-describedby={`${formId}-errors`}
                />
              </div>
            </Field>
            <div className="mt-2 flex gap-1.5">
              {AMOUNT_CHIPS.map((v) => (
                <button key={v} type="button" onClick={() => setAmount(String(v))} className="flex-1 rounded-md bg-surface-2 py-1 text-xs font-semibold text-muted hover:bg-surface-3 hover:text-text">
                  ${v}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className={clsx('grid gap-3', kind === 'LIMIT' && 'grid-cols-2')}>
            {kind === 'LIMIT' && (
              <Field label={`Price (${label})`} id={`${formId}-price`}>
                <Stepper id={`${formId}-price`} value={price} onChange={setPrice} suffix="¢" min={1} max={99} />
              </Field>
            )}
            <Field label="Shares" hint={side === 'SELL' ? `You have ${formatShares(held ?? 0)}` : undefined} id={`${formId}-shares`}>
              <Stepper id={`${formId}-shares`} value={shares} onChange={setShares} min={1} max={100_000} inputRef={amountRef} />
            </Field>
            {side === 'SELL' && (
              <div className={clsx('flex gap-1.5', kind === 'LIMIT' && 'col-span-2')}>
                {[0.25, 0.5, 1].map((f) => (
                  <button
                    key={f}
                    type="button"
                    disabled={!held}
                    onClick={() => setShares(String(Math.max(1, Math.floor((held ?? 0) * f))))}
                    className="flex-1 rounded-md bg-surface-2 py-1 text-xs font-semibold text-muted hover:bg-surface-3 hover:text-text disabled:opacity-40"
                  >
                    {f === 1 ? 'Max' : `${f * 100}%`}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <Preview quote={quote} side={side} kind={kind} />

        <div id={`${formId}-errors`} aria-live="polite" className="min-h-5">
          {errors.length > 0 && (parsedAmount !== undefined || parsedShares !== undefined || blocked) && (
            <p className="flex items-center gap-1.5 text-xs text-warn">
              <IconAlert className="size-3.5 shrink-0" /> {errors[0]}
            </p>
          )}
        </div>

        {signedOut && (
          <Link to="/wallet" className="flex h-12 w-full items-center justify-center rounded-lg bg-accent-strong font-semibold text-white hover:bg-[#6240e0]">
            Sign in to trade
          </Link>
        )}
        <Button type="submit" size="lg" variant={outcome === 'YES' ? 'yes' : 'no'} className={clsx('w-full', signedOut && 'hidden')} disabled={!canSubmit} loading={place.isPending}>
          {side === 'BUY' ? 'Buy' : 'Sell'} {label}
          {kind === 'MARKET' && side === 'BUY' && parsedAmount ? ` · ${formatUsd(parsedAmount)}` : ''}
        </Button>
        <p className="text-center text-[11px] text-faint">Simulated trading with demo USDC · no real money</p>
      </form>

      <ConfirmDialog
        state={confirming}
        market={market}
        liveQuote={quote}
        slippage={settings.slippageCents}
        pending={place.isPending}
        onCancel={() => setConfirming(null)}
        onConfirm={(input) => submit(input)}
      />
    </section>
  );
}

function Field({ label, hint, id, children }: { label: string; hint?: string | undefined; id: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between">
        <label htmlFor={id} className="text-xs font-semibold text-muted">
          {label}
        </label>
        {hint && <span className="tabular text-[11px] text-faint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Stepper({ id, value, onChange, suffix, min, max, inputRef }: { id: string; value: string; onChange: (v: string) => void; suffix?: string; min: number; max: number; inputRef?: React.Ref<HTMLInputElement> }) {
  const n = value === '' ? undefined : Number(value);
  const step = (d: number) => onChange(String(Math.min(max, Math.max(min, (n ?? (d > 0 ? min - 1 : min + 1)) + d))));
  return (
    <div className="flex h-11 items-center rounded-lg border border-line bg-surface-2 focus-within:border-accent">
      <button type="button" onClick={() => step(-1)} className="h-full px-3 text-muted hover:text-text" aria-label="Decrease">
        −
      </button>
      <input
        id={id}
        ref={inputRef}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            step(1);
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            step(-1);
          }
        }}
        className="tabular w-full min-w-0 bg-transparent text-center text-base font-semibold outline-none"
      />
      {suffix && <span className="pr-1 text-muted">{suffix}</span>}
      <button type="button" onClick={() => step(1)} className="h-full px-3 text-muted hover:text-text" aria-label="Increase">
        +
      </button>
    </div>
  );
}

function Preview({ quote: q, side, kind }: { quote: Quote; side: Side; kind: OrderKind }) {
  const rows: [string, string, string?][] = [];
  if (q.fillShares > 0) {
    rows.push(['Avg price', q.avgPrice !== undefined ? formatAvgCents(q.avgPrice) : '—']);
    rows.push([kind === 'LIMIT' ? 'Fills now' : 'Shares', formatShares(q.fillShares)]);
  }
  if (q.restShares > 0) rows.push(['Rests in book', `${formatShares(q.restShares)} shares`]);
  rows.push(['Fee', formatUsd(q.feeMicro), 'Fee = shares × rate × price × (1 − price), charged at match time']);
  if (side === 'BUY') {
    rows.push(['Total cost', formatUsd(q.totalMicro)]);
    if (q.maxPayoutMicro > 0) rows.push(['Payout if correct', formatUsd(q.maxPayoutMicro)]);
  } else if (q.fillShares > 0) {
    rows.push(['You receive', formatUsd(q.totalMicro)]);
  }
  const roi = q.totalMicro > 0 ? (q.profitIfWinMicro / q.totalMicro) * 100 : 0;
  return (
    <dl className="space-y-1.5 rounded-lg bg-surface-2/60 p-3 text-sm">
      {rows.map(([k, v, title]) => (
        <div key={k} className="flex justify-between gap-3">
          <dt className="text-muted" title={title}>
            {k}
          </dt>
          <dd className="tabular font-medium">{v}</dd>
        </div>
      ))}
      {side === 'BUY' && q.profitIfWinMicro > 0 && (
        <div className="flex justify-between gap-3 border-t border-line pt-1.5">
          <dt className="text-muted">Potential profit</dt>
          <dd className="tabular font-semibold text-yes">
            {formatUsd(q.profitIfWinMicro, { sign: true })} ({roi.toFixed(0)}%)
          </dd>
        </div>
      )}
      {q.priceImpact >= 2 && (
        <p className="flex items-center gap-1.5 pt-1 text-xs text-warn">
          <IconAlert className="size-3.5" /> Large order: average price is {q.priceImpact.toFixed(1)}¢ worse than the best price.
        </p>
      )}
    </dl>
  );
}

function ConfirmDialog({
  state,
  market,
  liveQuote,
  slippage,
  pending,
  onCancel,
  onConfirm,
}: {
  state: { input: PlaceOrderInput; quote: Quote } | null;
  market: Market;
  liveQuote: Quote;
  slippage: number;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (input: PlaceOrderInput) => void;
}) {
  if (!state) return <Dialog open={false} onClose={onCancel} title="Confirm order">{null}</Dialog>;
  const { input, quote } = state;
  const label = input.outcome === 'YES' ? market.yesLabel : market.noLabel;
  // Re-check against the live book while the dialog is open: tell the trader if it moved.
  const moved =
    quote.avgPrice !== undefined && liveQuote.avgPrice !== undefined && Math.abs(liveQuote.avgPrice - quote.avgPrice) >= Math.max(1, slippage / 2)
      ? { from: quote.avgPrice, to: liveQuote.avgPrice }
      : undefined;
  return (
    <Dialog open onClose={onCancel} title="Confirm order" description={market.question}>
      <dl className="space-y-2 text-sm">
        <Row k="Order" v={`${input.side === 'BUY' ? 'Buy' : 'Sell'} ${label} · ${input.type === 'LIMIT' ? `Limit @ ${input.price}¢` : 'Market'}`} />
        {input.type === 'MARKET' && input.side === 'BUY' && <Row k="Amount" v={formatUsd(input.amountMicro as Micro)} />}
        {input.shares !== undefined && <Row k="Shares" v={formatShares(input.shares)} />}
        {quote.avgPrice !== undefined && <Row k="Est. avg price" v={formatAvgCents(liveQuote.avgPrice ?? quote.avgPrice)} />}
        <Row k="Est. fee" v={formatUsd(liveQuote.feeMicro)} />
        <Row k={input.side === 'BUY' ? 'Est. total' : 'Est. proceeds'} v={formatUsd(liveQuote.totalMicro)} />
        {input.type === 'MARKET' && input.price !== undefined && <Row k="Worst accepted price" v={`${input.price}¢`} />}
      </dl>
      {moved && (
        <p role="alert" className="mt-3 rounded-lg border border-warn/40 bg-warn/10 p-2.5 text-sm text-warn">
          The price moved from {formatAvgCents(moved.from)} to {formatAvgCents(moved.to)} since you opened this. The order will only fill within your slippage limit.
        </p>
      )}
      <div className="mt-5 grid grid-cols-2 gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant={input.outcome === 'YES' ? 'yes' : 'no'} loading={pending} onClick={() => onConfirm(input)} data-autofocus>
          Confirm {input.side === 'BUY' ? 'buy' : 'sell'}
        </Button>
      </div>
      <p className="mt-3 text-center text-[11px] text-faint">Turn confirmations off in Settings for one-click trading.</p>
    </Dialog>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted">{k}</dt>
      <dd className="tabular text-right font-medium">{v}</dd>
    </div>
  );
}

function sanitizeDecimal(v: string): string {
  const cleaned = v.replace(/[^\d.]/g, '');
  const [whole, ...rest] = cleaned.split('.');
  const frac = rest.join('').slice(0, 2);
  return rest.length ? `${whole}.${frac}` : (whole ?? '');
}

export const DEMO_MAX_ORDER = 50 * MICRO_PER_USDC;
