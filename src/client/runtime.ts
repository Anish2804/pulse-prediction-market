import { QueryClient } from '@tanstack/react-query';
import type { AccountDelta, MakerFill, PortfolioSnapshot } from '@/server/protocol';
import { ExchangeClient, createWorkerTransport, type Transport } from './exchangeClient';
import { LiveRegistry, setRegistry } from './live';
import { mergePortfolio } from './portfolio';

export const qk = {
  markets: ['markets'] as const,
  market: (idOrSlug: string) => ['market', idOrSlug] as const,
  history: (marketId: string, range: string) => ['history', marketId, range] as const,
  portfolio: ['portfolio'] as const,
  leaderboard: (by: string) => ['leaderboard', by] as const,
  receipts: ['receipts'] as const,
};

export interface Runtime {
  client: ExchangeClient;
  registry: LiveRegistry;
  queryClient: QueryClient;
  transport: Transport & { reset?: () => Promise<void>; persist?: () => void; setAuthToken?: (token: string | null) => void };
}

let runtime: Runtime | undefined;

/** The exchange reports fills of your resting (maker) orders explicitly in account deltas. */
const fillListeners = new Set<(f: MakerFill) => void>();
export function onRestingFill(cb: (f: MakerFill) => void) {
  fillListeners.add(cb);
  return () => {
    fillListeners.delete(cb);
  };
}

export function getRuntime(): Runtime {
  if (!runtime) throw new Error('Runtime not created');
  return runtime;
}

export function createRuntime(transport?: Runtime['transport']): Runtime {
  const params = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const feed = params.get('feed') === 'sim' ? 'sim' : 'auto';
  const t = transport ?? createWorkerTransport(feed);
  // ?batch=off disables frame batching; used only to measure what batching buys (see PERFORMANCE.md).
  const client = new ExchangeClient(t, params.get('batch') !== 'off');
  const registry = new LiveRegistry(client);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Streaming channels keep live data fresh; queries are for request/response reads.
        staleTime: 15_000,
        gcTime: 5 * 60_000,
        retry: (count, err) => count < 2 && (err as { code?: string }).code !== 'MARKET_NOT_FOUND',
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });

  // Account channel → TanStack Query cache, so every portfolio consumer shares one source of truth.
  // A `null` snapshot means "not signed in" (server mode).
  registry.handler('account', {
    onSnapshot: (d) => queryClient.setQueryData(qk.portfolio, (d as PortfolioSnapshot | null) ?? null),
    onDelta: (d) => {
      for (const f of (d as AccountDelta).makerFills ?? []) for (const cb of fillListeners) cb(f);
      queryClient.setQueryData<PortfolioSnapshot | null>(qk.portfolio, (prev) => {
        if (!prev) return prev;
        return mergePortfolio(prev, d as AccountDelta);
      });
    },
  });

  // New markets (Up/Down rounds, live matches) appear via the ticker; refresh the list once.
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  registry.onUnknownMarket = (id) => {
    registry.knownMarkets.add(id);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void queryClient.invalidateQueries({ queryKey: qk.markets }), 300);
  };

  runtime = { client, registry, queryClient, transport: t };
  setRegistry(registry);
  if (typeof window !== 'undefined') {
    // Persist promptly when the tab is hidden or closed.
    const persist = () => t.persist?.();
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', () => document.hidden && persist());
  }
  return runtime;
}
