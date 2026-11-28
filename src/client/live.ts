/**
 * Live (streaming) state, kept OUTSIDE React and read with useSyncExternalStore.
 *
 * Why not put this in React state or TanStack Query?
 *  - Order books and tickers change many times per second. Storing them in a top-level React
 *    state would re-render every subscriber on every change.
 *  - Here, each component subscribes to exactly the key it renders (one market's ticker, one
 *    market's book), so a price change in market A never re-renders market B's card.
 */

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { BookLevel } from '@/engine/types';
import type { BookLevelChange, Channel, FeedStatus, PublicTrade, TickerEntry } from '@/server/protocol';
import type { BookSnapshot } from '@/engine/types';
import type { ChannelHandler, ExchangeClient } from './exchangeClient';

type Listener = () => void;

// ── Generic keyed store ──────────────────────────────────────────────────────────────────

export class KeyedStore<V> {
  private map = new Map<string, V>();
  private keyListeners = new Map<string, Set<Listener>>();
  private anyListeners = new Set<Listener>();
  version = 0;

  get = (key: string): V | undefined => this.map.get(key);
  entries = () => this.map;

  subscribeKey = (key: string, cb: Listener) => {
    let set = this.keyListeners.get(key);
    if (!set) this.keyListeners.set(key, (set = new Set()));
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  };

  subscribeAny = (cb: Listener) => {
    this.anyListeners.add(cb);
    return () => {
      this.anyListeners.delete(cb);
    };
  };

  replace(entries: Record<string, V>) {
    this.map = new Map(Object.entries(entries));
    this.version++;
    for (const set of this.keyListeners.values()) for (const cb of set) cb();
    for (const cb of this.anyListeners) cb();
  }

  patch(entries: Record<string, V>) {
    this.version++;
    for (const [k, v] of Object.entries(entries)) {
      this.map.set(k, v);
      const set = this.keyListeners.get(k);
      if (set) for (const cb of set) cb();
    }
    for (const cb of this.anyListeners) cb();
  }
}

// ── Order book ───────────────────────────────────────────────────────────────────────────

export interface BookView {
  bids: BookLevel[];
  asks: BookLevel[];
  version: number;
  ready: boolean;
}

export class BookStore {
  private bids = new Map<number, BookLevel>();
  private asks = new Map<number, BookLevel>();
  private listeners = new Set<Listener>();
  private view: BookView = { bids: [], asks: [], version: 0, ready: false };

  subscribe = (cb: Listener) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  getView = () => this.view;

  applySnapshot(s: BookSnapshot) {
    this.bids = new Map(s.bids.map((l) => [l.price, l]));
    this.asks = new Map(s.asks.map((l) => [l.price, l]));
    this.publish();
  }

  applyDelta(changes: BookLevelChange[]) {
    for (const c of changes) {
      const side = c.side === 'BID' ? this.bids : this.asks;
      if (c.shares <= 0) side.delete(c.price);
      else side.set(c.price, { price: c.price, shares: c.shares, orders: c.orders });
    }
    this.publish();
  }

  private publish() {
    // Sorting ≤ 99 levels is trivial; done once per batch, not per component.
    this.view = {
      bids: [...this.bids.values()].sort((a, b) => b.price - a.price),
      asks: [...this.asks.values()].sort((a, b) => a.price - b.price),
      version: this.view.version + 1,
      ready: true,
    };
    for (const cb of this.listeners) cb();
  }
}

// ── Trades tape ──────────────────────────────────────────────────────────────────────────

export class TradesStore {
  private trades: PublicTrade[] = [];
  private listeners = new Set<Listener>();
  subscribe = (cb: Listener) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  get = () => this.trades;
  applySnapshot(t: PublicTrade[]) {
    this.trades = t;
    this.emit();
  }
  applyDelta(t: PublicTrade[]) {
    // A delta can overlap the snapshot we just received (updates are absolute); dedupe by id.
    const seen = new Set(this.trades.map((x) => x.id));
    const fresh = t.filter((x) => !seen.has(x.id));
    if (!fresh.length) return;
    this.trades = [...fresh, ...this.trades].slice(0, 60);
    this.emit();
  }
  private emit() {
    for (const cb of this.listeners) cb();
  }
}

// ── Registry of channel → store, one handler per channel ─────────────────────────────────

export class LiveRegistry {
  readonly ticker = new KeyedStore<TickerEntry>();
  readonly feed = new KeyedStore<FeedStatus>();
  private books = new Map<string, BookStore>();
  private tapes = new Map<string, TradesStore>();
  private handlers = new Map<Channel, ChannelHandler>();
  /** Called when the ticker mentions a market the UI has never seen (e.g. a new Up/Down round). */
  onUnknownMarket: (id: string) => void = () => {};
  knownMarkets = new Set<string>();

  constructor(readonly client: ExchangeClient) {}

  book(marketId: string) {
    let s = this.books.get(marketId);
    if (!s) this.books.set(marketId, (s = new BookStore()));
    return s;
  }

  tape(marketId: string) {
    let s = this.tapes.get(marketId);
    if (!s) this.tapes.set(marketId, (s = new TradesStore()));
    return s;
  }

  handler(channel: Channel, account?: ChannelHandler): ChannelHandler {
    const existing = this.handlers.get(channel);
    if (existing) return existing;
    let h: ChannelHandler;
    if (channel === 'ticker') {
      h = {
        onSnapshot: (d) => this.ticker.replace(d as Record<string, TickerEntry>),
        onDelta: (d) => {
          const patch = d as Record<string, TickerEntry>;
          this.ticker.patch(patch);
          for (const id of Object.keys(patch)) if (!this.knownMarkets.has(id)) this.onUnknownMarket(id);
        },
      };
    } else if (channel === 'feed') {
      h = {
        onSnapshot: (d) => this.feed.replace({ status: d as FeedStatus }),
        onDelta: (d) => this.feed.patch({ status: d as FeedStatus }),
      };
    } else if (channel.startsWith('book:')) {
      const store = this.book(channel.slice(5));
      h = { onSnapshot: (d) => store.applySnapshot(d as BookSnapshot), onDelta: (d) => store.applyDelta(d as BookLevelChange[]) };
    } else if (channel.startsWith('trades:')) {
      const store = this.tape(channel.slice(7));
      h = { onSnapshot: (d) => store.applySnapshot(d as PublicTrade[]), onDelta: (d) => store.applyDelta(d as PublicTrade[]) };
    } else if (account) {
      h = account;
    } else {
      throw new Error(`No handler for ${channel}`);
    }
    this.handlers.set(channel, h);
    return h;
  }
}

// ── React bindings ───────────────────────────────────────────────────────────────────────

let registry: LiveRegistry | undefined;
export function setRegistry(r: LiveRegistry) {
  registry = r;
}
export function getRegistry(): LiveRegistry {
  if (!registry) throw new Error('LiveRegistry not initialised');
  return registry;
}

/** Keep a channel subscribed while the calling component is mounted (ref-counted). */
export function useChannel(channel: Channel | undefined) {
  useEffect(() => {
    if (!channel) return;
    const r = getRegistry();
    return r.client.subscribe(channel, r.handler(channel));
  }, [channel]);
}

const noopSubscribe = () => () => {};

export function useTicker(marketId: string | undefined): TickerEntry | undefined {
  const r = getRegistry();
  return useSyncExternalStore(
    marketId ? (cb) => r.ticker.subscribeKey(marketId, cb) : noopSubscribe,
    () => (marketId ? r.ticker.get(marketId) : undefined),
  );
}

export function useBook(marketId: string): BookView {
  useChannel(`book:${marketId}`);
  const store = getRegistry().book(marketId);
  return useSyncExternalStore(store.subscribe, store.getView);
}

export function useTrades(marketId: string): PublicTrade[] {
  useChannel(`trades:${marketId}`);
  const store = getRegistry().tape(marketId);
  return useSyncExternalStore(store.subscribe, store.get);
}

export function useFeed(): FeedStatus | undefined {
  useChannel('feed');
  const r = getRegistry();
  return useSyncExternalStore((cb) => r.feed.subscribeKey('status', cb), () => r.feed.get('status'));
}

export function useConnection() {
  const c = getRegistry().client;
  return useSyncExternalStore(c.subscribeInfo, c.getInfo);
}

/** Best executable price for an action, in own-outcome cents (what a market BUY would pay now). */
export function useQuote(marketId: string | undefined) {
  const t = useTicker(marketId);
  return useMemo(() => {
    if (!t) return undefined;
    return {
      buyYes: t.ask,
      buyNo: t.bid !== undefined ? 100 - t.bid : undefined,
      sellYes: t.bid,
      sellNo: t.ask !== undefined ? 100 - t.ask : undefined,
      price: t.price,
    };
  }, [t]);
}
