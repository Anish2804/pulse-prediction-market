import { useMutation, useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { create } from 'zustand';
import type { Order, PlaceOrderInput } from '@/engine/types';
import type { CandleRange, MarketSummary, PortfolioSnapshot } from '@/server/protocol';
import { ClientRpcError } from './exchangeClient';
import { useChannel } from './live';
import { getRuntime, qk } from './runtime';
import { toast } from '@/ui/toast';
import { formatUsd } from '@/engine/money';

const rpc = () => getRuntime().client;

export function useMarkets() {
  useChannel('ticker');
  return useQuery({
    queryKey: qk.markets,
    queryFn: async () => {
      const list = await rpc().rpc('listMarkets');
      const known = getRuntime().registry.knownMarkets;
      for (const m of list) known.add(m.market.id);
      return list;
    },
    staleTime: 30_000,
  });
}

export function useMarket(idOrSlug: string) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: qk.market(idOrSlug),
    queryFn: () => rpc().rpc('getMarket', { idOrSlug }),
    // Seed from the list cache so navigating from a card renders instantly.
    initialData: () => {
      const list = qc.getQueryData<MarketSummary[]>(qk.markets);
      const hit = list?.find((m) => m.market.slug === idOrSlug || m.market.id === idOrSlug);
      return hit ? { summary: hit, fees: { takerBps: 0, makerBps: 0 } } : undefined;
    },
    initialDataUpdatedAt: 0, // always refetch once for fee rates and fresh status
  });
}

export function useHistory(marketId: string | undefined, range: CandleRange) {
  return useQuery({
    queryKey: qk.history(marketId ?? '', range),
    queryFn: () => rpc().rpc('getHistory', { marketId: marketId!, range }),
    enabled: Boolean(marketId),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

/**
 * Portfolio is pushed over the `account` channel; the query only provides the first load.
 * `null` = signed out (server mode). Selectors only ever see a real snapshot.
 */
export function usePortfolio<T = PortfolioSnapshot>(select?: (p: PortfolioSnapshot) => T) {
  useChannel('account');
  return useQuery({
    queryKey: qk.portfolio,
    queryFn: async (): Promise<PortfolioSnapshot | null> => {
      const c = rpc();
      if (c.info.mode === 'server' && !c.info.accountId) return null;
      return c.rpc('getPortfolio');
    },
    staleTime: Number.POSITIVE_INFINITY,
    select: (p: PortfolioSnapshot | null): T | null => (p === null ? null : select ? select(p) : (p as unknown as T)),
  });
}

/** Whether this connection can trade (always in demo mode; after sign-in in server mode). */
export function useSignedIn(): boolean {
  const { data } = usePortfolio((p) => p.account.id);
  return Boolean(data);
}

export function useLeaderboard(by: 'pnl' | 'volume') {
  return useQuery({ queryKey: qk.leaderboard(by), queryFn: () => rpc().rpc('leaderboard', { by }), refetchInterval: 10_000 });
}

// ── Optimistic orders ───────────────────────────────────────────────────────────────────

export interface PendingOrder {
  clientOrderId: string;
  input: PlaceOrderInput;
  state: 'submitting' | 'cancelling';
  orderId?: string;
  at: number;
}

interface PendingState {
  pending: Record<string, PendingOrder>;
  add(p: PendingOrder): void;
  remove(clientOrderId: string): void;
  markCancelling(orderId: string): void;
  unmarkCancelling(orderId: string): void;
}

/** UI-only state for in-flight actions. Server state lives in the query cache. */
export const usePending = create<PendingState>((set) => ({
  pending: {},
  add: (p) => set((s) => ({ pending: { ...s.pending, [p.clientOrderId]: p } })),
  remove: (id) =>
    set((s) => {
      const next = { ...s.pending };
      delete next[id];
      return { pending: next };
    }),
  markCancelling: (orderId) => set((s) => ({ pending: { ...s.pending, [`cancel:${orderId}`]: { clientOrderId: `cancel:${orderId}`, orderId, state: 'cancelling', at: Date.now(), input: {} as PlaceOrderInput } } })),
  unmarkCancelling: (orderId) =>
    set((s) => {
      const next = { ...s.pending };
      delete next[`cancel:${orderId}`];
      return { pending: next };
    }),
}));

export function newClientOrderId(): string {
  return `web-${crypto.randomUUID()}`;
}

export function describeError(e: unknown): string {
  if (e instanceof ClientRpcError) return e.message;
  return 'Something went wrong. Nothing was changed.';
}

/**
 * Place an order.
 *  - The caller supplies the idempotency key (clientOrderId), generated once per ticket submission
 *    and reused on retry, so a double-click or a retried request can never create two orders.
 *  - While in flight, a "Submitting…" row appears immediately (optimistic); it is removed when
 *    the server answers. On failure nothing else needs undoing because no server state was
 *    assumed locally, so rollback is just removing the pending row and showing why.
 */
export function usePlaceOrder() {
  const add = usePending((s) => s.add);
  const remove = usePending((s) => s.remove);
  return useMutation({
    mutationFn: (input: PlaceOrderInput) => rpc().rpc('placeOrder', input),
    onMutate: (input) => add({ clientOrderId: input.clientOrderId, input, state: 'submitting', at: Date.now() }),
    onSuccess: ({ order, duplicate }) => {
      if (duplicate) return;
      announceOrder(order);
    },
    onError: (e) => toast({ kind: 'error', title: 'Order not placed', body: describeError(e) }),
    onSettled: (_d, _e, input) => remove(input.clientOrderId),
  });
}

function announceOrder(o: Order) {
  const what = `${o.side === 'BUY' ? 'Bought' : 'Sold'} ${o.filledShares} ${o.outcome}`;
  if (o.status === 'FILLED') {
    toast({ kind: 'success', title: 'Order filled', body: `${what} · ${o.side === 'BUY' ? `spent ${formatUsd(o.spentMicro)}` : 'done'}` });
  } else if (o.status === 'PARTIAL') {
    toast({ kind: 'info', title: 'Partially filled', body: `${what}; ${o.shares - o.filledShares} shares resting @ ${o.price}¢` });
  } else if (o.status === 'OPEN') {
    toast({ kind: 'info', title: 'Limit order placed', body: `${o.side === 'BUY' ? 'Buy' : 'Sell'} ${o.shares} ${o.outcome} @ ${o.price}¢ is resting in the book` });
  } else if (o.status === 'CANCELLED' && o.filledShares > 0) {
    toast({ kind: 'info', title: 'Partially filled', body: `${what}; the rest was cancelled (not enough liquidity at your price)` });
  } else if (o.status === 'CANCELLED') {
    toast({ kind: 'error', title: 'Not filled', body: 'No liquidity at an acceptable price. Nothing was spent.' });
  }
}

export function useCancelOrder() {
  const qc = useQueryClient();
  const mark = usePending((s) => s.markCancelling);
  const unmark = usePending((s) => s.unmarkCancelling);
  return useMutation({
    mutationFn: (orderId: string) => rpc().rpc('cancelOrder', { orderId }),
    onMutate: async (orderId) => {
      // Optimistic: hide the order from Open immediately; keep a snapshot for rollback.
      mark(orderId);
      await qc.cancelQueries({ queryKey: qk.portfolio });
      const prev = qc.getQueryData<PortfolioSnapshot>(qk.portfolio);
      if (prev) qc.setQueryData<PortfolioSnapshot>(qk.portfolio, { ...prev, openOrders: prev.openOrders.filter((o) => o.id !== orderId) });
      return { prev };
    },
    onError: (e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.portfolio, ctx.prev); // rollback
      toast({ kind: 'error', title: 'Cancel failed', body: describeError(e) });
    },
    onSuccess: () => toast({ kind: 'info', title: 'Order cancelled', body: 'Reserved funds were returned to your balance.' }),
    onSettled: (_d, _e, id) => unmark(id),
  });
}

export function useReplaceOrder() {
  return useMutation({
    mutationFn: (v: { orderId: string; clientOrderId: string; price?: number; shares?: number }) => rpc().rpc('replaceOrder', v),
    onSuccess: ({ placed }) => {
      if (placed.duplicate) return;
      const o = placed.order;
      toast({ kind: 'success', title: 'Order replaced', body: o.status === 'FILLED' ? `New order filled: ${o.filledShares} ${o.outcome}` : `Now ${o.side === 'BUY' ? 'buying' : 'selling'} ${o.shares - o.filledShares} ${o.outcome} @ ${o.price}¢` });
    },
    onError: (e) => toast({ kind: 'error', title: 'Replace failed', body: `${describeError(e)} Your original order is unchanged.` }),
  });
}

export function useCancelAll() {
  return useMutation({
    mutationFn: (marketId?: string) => rpc().rpc('cancelAll', marketId ? { marketId } : {}),
    onSuccess: ({ cancelled }) => toast({ kind: 'info', title: 'Orders cancelled', body: `${cancelled} open order${cancelled === 1 ? '' : 's'} cancelled.` }),
    onError: (e) => toast({ kind: 'error', title: 'Cancel failed', body: describeError(e) }),
  });
}

export function useDeposit() {
  return useMutation({
    mutationFn: (amountMicro: number) => rpc().rpc('deposit', { amountMicro }),
    onSuccess: (_a, amount) => toast({ kind: 'success', title: 'Demo funds added', body: `${formatUsd(amount)} of simulated USDC added.` }),
    onError: (e) => toast({ kind: 'error', title: 'Deposit failed', body: describeError(e) }),
  });
}
