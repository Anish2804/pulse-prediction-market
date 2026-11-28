import { useMemo } from 'react';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { Market } from '@/engine/types';
import { useMarkets } from '@/client/queries';
import { safeStorage } from '@/ui/hooks';
import { MarketCard } from './MarketCard';

/** Recently viewed markets: a per-viewer convenience kept in localStorage (when available). */
interface RecentState {
  ids: string[];
  visit(id: string): void;
  clear(): void;
}

export const useRecent = create<RecentState>()(
  persist(
    (set) => ({
      ids: [],
      visit: (id) => set((s) => ({ ids: [id, ...s.ids.filter((x) => x !== id)].slice(0, 8) })),
      clear: () => set({ ids: [] }),
    }),
    { name: 'pulse-recent', storage: createJSONStorage(() => safeStorage) },
  ),
);

export function RecentlyViewed() {
  const ids = useRecent((s) => s.ids);
  const { data } = useMarkets();
  const markets = useMemo(() => {
    const byId = new Map((data ?? []).map((m) => [m.market.id, m.market]));
    return ids.map((id) => byId.get(id)).filter((m): m is Market => Boolean(m));
  }, [ids, data]);
  if (markets.length === 0) return null;
  return (
    <section aria-labelledby="recent-title" className="mb-7">
      <h2 id="recent-title" className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted">
        Recently viewed
      </h2>
      <div className="scrollbar-thin -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2">
        {markets.map((m) => (
          <MarketCard key={m.id} market={m} variant="rail" />
        ))}
      </div>
    </section>
  );
}
