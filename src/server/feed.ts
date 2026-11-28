import type { Asset, PriceSource, SpotPrice } from '@/sim/simulator';
import { gaussian, perSqrtSecond } from '@/sim/math';

/**
 * Spot price feed for BTC / ETH / SOL.
 *
 *  - 'auto': connect to Coinbase Exchange's public WebSocket ticker (no API key required).
 *    If no price arrives within a few seconds, or the socket drops, fall back to a clearly
 *    labelled simulated random walk and retry the live feed in the background.
 *  - 'simulated': never touch the network (used by tests and the ?feed=sim URL flag).
 */

const COINBASE_URL = 'wss://ws-feed.exchange.coinbase.com';
const PRODUCTS: Record<string, Asset> = { 'BTC-USD': 'BTC', 'ETH-USD': 'ETH', 'SOL-USD': 'SOL' };
const DEFAULTS: Record<Asset, number> = { BTC: 9_500_000, ETH: 350_000, SOL: 18_000 };
const VOL: Record<Asset, number> = { BTC: 0.5, ETH: 0.65, SOL: 0.8 };

/** "97123.4" → 9712340 (integer US cents) without float rounding surprises. */
export function parseUsdToCents(s: string): number | undefined {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) return undefined;
  const frac = ((m[2] ?? '') + '00').slice(0, 2);
  const roundUp = (m[2]?.[2] ?? '0') >= '5' ? 1 : 0;
  return Number(m[1]) * 100 + Number(frac) + roundUp;
}

type WsCtor = new (url: string) => WebSocket;

export class PriceFeed implements PriceSource {
  mode: 'connecting' | 'live' | 'simulated';
  readonly prices: Partial<Record<Asset, SpotPrice>> = {};
  private ws: WebSocket | undefined;
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private simTimer: ReturnType<typeof setInterval> | undefined;
  private retries = 0;
  private stopped = false;

  constructor(
    private readonly opts: {
      live: boolean;
      onChange: () => void;
      WebSocketImpl?: WsCtor | undefined;
      seedPrices?: Partial<Record<Asset, number>> | undefined;
    },
  ) {
    this.mode = opts.live ? 'connecting' : 'simulated';
    for (const a of Object.keys(DEFAULTS) as Asset[]) {
      const seed = opts.seedPrices?.[a];
      if (seed) this.prices[a] = { usdCents: seed, ts: Date.now(), source: 'simulated' };
    }
  }

  get(asset: Asset): SpotPrice | undefined {
    return this.prices[asset];
  }

  start() {
    this.startSimulation();
    if (this.opts.live) this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.fallbackTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.simTimer);
    this.ws?.close();
  }

  private connect() {
    const Ctor = this.opts.WebSocketImpl ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
    if (!Ctor) return this.fallBack();
    try {
      this.ws = new Ctor(COINBASE_URL);
    } catch {
      return this.fallBack();
    }
    const ws = this.ws;
    this.fallbackTimer = setTimeout(() => {
      if (this.mode !== 'live') this.fallBack();
    }, 6_000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', product_ids: Object.keys(PRODUCTS), channels: ['ticker'] }));
    };
    ws.onmessage = (ev: MessageEvent) => {
      let msg: { type?: string; product_id?: string; price?: string };
      try {
        msg = JSON.parse(String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (msg.type !== 'ticker' || !msg.product_id || !msg.price) return;
      const asset = PRODUCTS[msg.product_id];
      const cents = parseUsdToCents(msg.price);
      if (!asset || !cents) return;
      this.prices[asset] = { usdCents: cents, ts: Date.now(), source: 'live' };
      this.retries = 0;
      if (this.mode !== 'live') {
        this.mode = 'live';
        clearTimeout(this.fallbackTimer);
      }
      this.opts.onChange();
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this.stopped) return;
      this.fallBack();
    };
  }

  private fallBack() {
    if (this.stopped) return;
    clearTimeout(this.fallbackTimer);
    if (this.mode !== 'simulated') {
      this.mode = 'simulated';
      this.opts.onChange();
    }
    // Exponential backoff for live retries: 5s, 10s, 20s … capped at 2 min.
    const delay = Math.min(120_000, 5_000 * 2 ** this.retries++);
    clearTimeout(this.retryTimer);
    if (this.opts.live) this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** Geometric random walk, used whenever live data is unavailable or stale. */
  private startSimulation() {
    let last = Date.now();
    this.simTimer = setInterval(() => {
      const now = Date.now();
      const dt = (now - last) / 1000;
      last = now;
      let changed = false;
      for (const asset of Object.keys(DEFAULTS) as Asset[]) {
        const cur = this.prices[asset];
        // While first connecting to the live feed, publish nothing rather than a placeholder price.
        if (this.opts.live && this.mode === 'connecting') continue;
        if (cur && cur.source === 'live' && now - cur.ts < 10_000) continue;
        const base = cur?.usdCents ?? DEFAULTS[asset];
        const sigma = perSqrtSecond(VOL[asset]) * 6; // a little livelier than reality so short rounds move
        const next = Math.max(1, Math.round(base * Math.exp(sigma * Math.sqrt(dt) * gaussian(Math.random))));
        this.prices[asset] = { usdCents: next, ts: now, source: 'simulated' };
        changed = true;
      }
      if (changed) this.opts.onChange();
    }, 1_000);
  }
}
