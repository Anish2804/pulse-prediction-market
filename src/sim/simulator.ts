/**
 * Market simulation: drives the exchange with bot traders so the terminal has realistic,
 * continuously changing order flow to render.
 *
 * Everything produced here is SIMULATED and labelled as such in the UI. The only real-world
 * input is the BTC/ETH/SOL spot price feed (when reachable), which drives crypto fair values
 * and Up/Down round settlement.
 */

import type { Exchange } from '@/engine/exchange';
import { isEngineError } from '@/engine/errors';
import { MICRO_PER_USDC } from '@/engine/money';
import type { Market, Outcome, PricePoint } from '@/engine/types';
import { LIVE_TEAMS, TEMPLATES, formatUsdStrike, slugify, type MarketTemplate } from './catalog';
import { clamp, createRng, gaussian, logit, matchProbabilities, perSqrtSecond, probAbove, sigmoid, toCents } from './math';

export type Asset = 'BTC' | 'ETH' | 'SOL';
export interface SpotPrice {
  usdCents: number;
  ts: number;
  source: 'live' | 'simulated';
}
export interface PriceSource {
  get(asset: Asset): SpotPrice | undefined;
}

export type Intensity = 'calm' | 'normal' | 'busy' | 'stress';
const INTENSITY: Record<Intensity, number> = { calm: 0.4, normal: 1, busy: 3, stress: 12 };

export const USER_ID = 'you';
export const UPDOWN_ROUND_MS = 5 * 60_000;
export const LIVE_MATCH_MS = 12 * 60_000; // 90 match-minutes compressed into 12 real minutes.
const DAY = 86_400_000;
const ANNUAL_VOL: Record<Asset, number> = { BTC: 0.5, ETH: 0.65, SOL: 0.8 };

const MAKERS = [
  { id: 'mm-1', name: 'Aurora Liquidity (bot)', halfSpread: 1, size: [40, 140] as const },
  { id: 'mm-2', name: 'Basalt Markets (bot)', halfSpread: 2, size: [60, 220] as const },
  { id: 'mm-3', name: 'Cobalt Quant (bot)', halfSpread: 4, size: [100, 320] as const },
];
const TAKERS = [
  { id: 'tk-1', name: 'Delta Momentum (bot)', informed: 0.75 },
  { id: 'tk-2', name: 'Echo Retail (bot)', informed: 0.45 },
  { id: 'tk-3', name: 'Foxtrot Swing (bot)', informed: 0.6 },
  { id: 'tk-4', name: 'Gamma Contrarian (bot)', informed: 0.3 },
];

interface FairState {
  /** Current fair probability 0..1. */
  p: number;
  model: MarketTemplate['model'] | { type: 'updown' } | { type: 'live'; side: 'home' | 'over' };
  /** For walk models: logit-space mean. */
  mean?: number;
  vol?: number;
  strikeUsdCents?: number;
  asset?: Asset;
  feedSourceAtOpen?: SpotPrice['source'];
}

interface MatchState {
  id: string;
  home: string;
  away: string;
  homeRate: number; // expected goals over 90'
  awayRate: number;
  homeScore: number;
  awayScore: number;
  kickoff: number;
  markets: string[]; // [winMarketId, overMarketId]
  finished: boolean;
}

export interface SimState {
  fair: Record<string, FairState>;
  templateGen: Record<string, number>;
  matches: MatchState[];
  nextMatchTeams: number;
  launchedAt: number;
  lastSample: number;
  mmOrders: Record<string, Record<string, string[]>>; // market → maker → order ids
  mmQuotedAt: Record<string, { p: number; ts: number }>; // `${market}|${maker}`
  updownRounds: Record<Asset, string[]>; // recent round ids, newest last
}

export function createSimState(now: number): SimState {
  return {
    fair: {},
    templateGen: {},
    matches: [],
    nextMatchTeams: 0,
    launchedAt: now,
    lastSample: now,
    mmOrders: {},
    mmQuotedAt: {},
    updownRounds: { BTC: [], ETH: [], SOL: [] },
  };
}

let clientSeq = 0;
const cid = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(clientSeq++).toString(36)}`;

export class Simulator {
  intensity: Intensity = 'normal';
  /** When false, bots only make markets (quote) and never take liquidity: a calmer shared venue. */
  takers = true;
  private rng: () => number;

  constructor(
    readonly ex: Exchange,
    readonly sim: SimState,
    readonly feed: PriceSource,
    seed = 42,
  ) {
    this.rng = createRng(seed);
  }

  // ── Bootstrap ──────────────────────────────────────────────────────────────────────────

  bootstrap(now: number, opts: { demoUser?: boolean } = {}) {
    for (const m of MAKERS) this.ex.createAccount(m.id, m.name, 5_000_000 * MICRO_PER_USDC, { isBot: true, now });
    for (const t of TAKERS) this.ex.createAccount(t.id, t.name, 250_000 * MICRO_PER_USDC, { isBot: true, now });
    // Demo account: $1,000 demo USDC plus a $25 promo line (displayed, not spendable).
    if (opts.demoUser ?? true) this.ex.createAccount(USER_ID, 'You', 1_000 * MICRO_PER_USDC, { now, promoMicro: 25 * MICRO_PER_USDC });

    this.ensureTemplates(now);
    this.ensureUpDown(now);
    this.ensureMatches(now);
  }

  /**
   * First-generation markets. Crypto markets are created only once the feed has a real price:
   * a strike derived from a placeholder would make the market meaningless.
   */
  private ensureTemplates(now: number) {
    for (const t of TEMPLATES) {
      if (this.sim.templateGen[t.key] !== undefined) continue;
      if (t.model.type === 'cryptoThreshold' && !this.feed.get(t.model.asset)) continue;
      this.spawnTemplate(t, now, true);
    }
  }

  private spawnTemplate(t: MarketTemplate, now: number, seedHistory: boolean) {
    // No real price: don't invent a strike. First generations are retried by ensureTemplates();
    // replacements always have a price in practice (the market they replace needed one).
    if (t.model.type === 'cryptoThreshold' && !this.feed.get(t.model.asset)) return;
    let gen = (this.sim.templateGen[t.key] ?? 0) + 1;
    // After recovery the simulator's bookkeeping may lag the replayed markets; skip used ids.
    while (this.ex.state.markets[gen === 1 ? t.key : `${t.key}-${gen}`]) gen++;
    this.sim.templateGen[t.key] = gen;
    const id = gen === 1 ? t.key : `${t.key}-${gen}`;
    let question = t.question;
    const fair: FairState = { p: 0.5, model: t.model };
    if (t.model.type === 'cryptoThreshold') {
      const spot = this.feed.get(t.model.asset)!;
      fair.feedSourceAtOpen = spot.source;
      const step = t.model.asset === 'BTC' ? 50_000 : t.model.asset === 'ETH' ? 2_500 : 100; // $500 / $25 / $1 in cents
      const strike = Math.max(step, Math.round((spot.usdCents * t.model.strikeFactor) / step) * step);
      fair.strikeUsdCents = strike;
      fair.asset = t.model.asset;
      question = t.question.replace('{strike}', formatUsdStrike(strike));
      fair.p = probAbove(spot.usdCents, strike, perSqrtSecond(ANNUAL_VOL[t.model.asset]), (t.days * DAY) / 1000);
    } else {
      // Spread templates around their mean so they don't all start identically.
      fair.mean = logit(t.model.mean);
      fair.vol = t.model.vol;
      fair.p = clamp(sigmoid(fair.mean + gaussian(this.rng) * 0.25), 0.04, 0.96);
    }
    const market: Market = {
      id,
      slug: slugify(`${question}-${gen}`),
      question,
      description: t.description,
      category: t.category,
      kind: 'EVENT',
      status: 'OPEN',
      createdAt: now,
      closesAt: now + t.days * DAY,
      resolution: t.resolution,
      yesLabel: 'Yes',
      noLabel: 'No',
      tags: [...t.tags, ...(t.trending ? ['Trending'] : [])],
    };
    this.sim.fair[id] = fair;
    this.ex.addMarket(market, seedHistory ? this.syntheticHistory(fair.p, now, 7 * DAY) : [{ t: now, yes: toCents(fair.p) }]);
  }

  /** A believable (but clearly labelled simulated) week of history ending at the current fair value. */
  private syntheticHistory(endP: number, now: number, span: number): PricePoint[] {
    const points: PricePoint[] = [];
    const step = 20 * 60_000;
    let x = logit(clamp(endP, 0.03, 0.97));
    for (let t = now; t >= now - span; t -= step) {
      points.push({ t, yes: toCents(sigmoid(x)) });
      x += gaussian(this.rng) * 0.07 + (this.rng() < 0.01 ? gaussian(this.rng) * 0.4 : 0);
      x = clamp(x, -3.5, 3.5);
    }
    return points.reverse();
  }

  // ── Up/Down rounds ─────────────────────────────────────────────────────────────────────

  private ensureUpDown(now: number) {
    for (const asset of ['BTC', 'ETH'] as const) {
      const rounds = this.sim.updownRounds[asset];
      const currentId = rounds.at(-1);
      const current = currentId ? this.ex.state.markets[currentId] : undefined;
      if (current && current.status === 'OPEN' && now < current.closesAt) continue;
      const roundStart = Math.floor(now / UPDOWN_ROUND_MS) * UPDOWN_ROUND_MS;
      const roundEnd = roundStart + UPDOWN_ROUND_MS;
      if (roundEnd - now < 20_000) continue; // too close to the boundary; wait for the next round
      const spot = this.feed.get(asset);
      if (!spot) continue; // never open a round on a placeholder price
      const id = `ud-${asset}-${roundStart}`;
      if (this.ex.state.markets[id]) continue;
      const name = asset === 'BTC' ? 'Bitcoin' : 'Ethereum';
      const market: Market = {
        id,
        slug: `${asset.toLowerCase()}-up-or-down-${roundStart}`,
        question: `${name} Up or Down: 5-minute round`,
        description: `Will ${asset} be higher at the end of this round than at its start?`,
        category: 'Crypto',
        kind: 'UPDOWN',
        status: 'OPEN',
        createdAt: now,
        closesAt: roundEnd,
        resolution: {
          source: `${asset}-USD spot from the PULSE price feed (${spot.source === 'live' ? 'Coinbase public ticker' : 'simulated feed: live feed unreachable'}).`,
          rules: `UP (Yes) if the feed price at round end is strictly above the opening price ${formatUsdStrike(spot.usdCents)}. Equal or lower resolves DOWN (No).`,
          edgeCases: 'If the feed is stale (>15s) at round end, or switched between live and simulated during the round, the round is voided and stakes are refunded.',
        },
        yesLabel: 'Up',
        noLabel: 'Down',
        tags: ['Up/Down', asset],
        updown: { asset, strikeUsdCents: spot.usdCents, roundStart, roundEnd },
      };
      this.sim.fair[id] = { p: 0.5, model: { type: 'updown' }, strikeUsdCents: spot.usdCents, asset, feedSourceAtOpen: spot.source };
      this.ex.addMarket(market, [{ t: now, yes: 50 }]);
      rounds.push(id);
      // Keep a short history of rounds; purge books of old ones (user positions are kept).
      while (rounds.length > 12) {
        const old = rounds.shift()!;
        this.ex.purgeMarket(old);
        delete this.sim.fair[old];
        delete this.sim.mmOrders[old];
      }
    }
  }

  private settleUpDown(m: Market, now: number) {
    const meta = m.updown!;
    const spot = this.feed.get(meta.asset);
    const fair = this.sim.fair[m.id];
    if (!spot || now - spot.ts > 15_000) {
      this.ex.voidMarket(m.id, 'price feed stale at round end', now);
    } else if (fair?.feedSourceAtOpen && fair.feedSourceAtOpen !== spot.source) {
      this.ex.voidMarket(m.id, 'price source changed during round', now);
    } else {
      this.ex.patchMarket(m.id, { updown: { ...meta, settleUsdCents: spot.usdCents } });
      this.ex.resolveMarket(m.id, spot.usdCents > meta.strikeUsdCents ? 'YES' : 'NO', now);
    }
  }

  // ── Live matches (fictional) ───────────────────────────────────────────────────────────

  private ensureMatches(now: number) {
    const active = this.sim.matches.filter((x) => !x.finished);
    if (active.length >= 2) return;
    const lastKick = Math.max(0, ...active.map((x) => x.kickoff));
    const kickoff = active.length === 0 ? now - LIVE_MATCH_MS * 0.35 : Math.max(now + 45_000, lastKick + LIVE_MATCH_MS / 2);
    const [home, away] = LIVE_TEAMS[this.sim.nextMatchTeams++ % LIVE_TEAMS.length]!;
    const id = `live-${kickoff}`;
    const homeRate = 1.2 + this.rng() * 0.8;
    const awayRate = 0.9 + this.rng() * 0.7;
    const match: MatchState = { id, home, away, homeRate, awayRate, homeScore: 0, awayScore: 0, kickoff, markets: [], finished: false };
    const live = { home, away, homeScore: 0, awayScore: 0, minute: 0, kickoff, durationMs: LIVE_MATCH_MS };
    const base = {
      category: 'Football' as const,
      kind: 'LIVE' as const,
      status: 'OPEN' as const,
      createdAt: now,
      closesAt: kickoff + LIVE_MATCH_MS,
      yesLabel: 'Yes',
      noLabel: 'No',
    };
    const win: Market = {
      ...base,
      id: `${id}-win`,
      slug: slugify(`${home}-vs-${away}-win-${kickoff}`),
      question: `Will ${home} beat ${away}?`,
      description: 'Fictional in-play match, simulated minute by minute. A draw resolves NO.',
      resolution: { source: 'Simulated match engine (fictional teams). Not a real fixture.', rules: `YES if ${home} wins in regular time. Draw or loss: NO.`, edgeCases: 'Match abandoned: voided, stakes refunded.' },
      tags: ['Live', 'Match result'],
      live: { ...live },
    };
    const over: Market = {
      ...base,
      id: `${id}-ou`,
      slug: slugify(`${home}-vs-${away}-over-2-5-${kickoff}`),
      question: `${home} vs ${away}: Over 2.5 goals?`,
      description: 'Fictional in-play match. YES = Over 2.5 total goals, NO = Under.',
      resolution: { source: 'Simulated match engine (fictional teams). Not a real fixture.', rules: 'YES (Over) if 3 or more total goals in regular time; otherwise NO (Under).', edgeCases: 'Match abandoned: voided, stakes refunded.' },
      yesLabel: 'Over',
      noLabel: 'Under',
      tags: ['Live', 'Totals', 'Over/Under'],
      live: { ...live },
    };
    for (const m of [win, over]) this.ex.addMarket(m, [{ t: now, yes: 50 }]);
    this.sim.fair[win.id] = { p: 0.5, model: { type: 'live', side: 'home' } };
    this.sim.fair[over.id] = { p: 0.5, model: { type: 'live', side: 'over' } };
    match.markets = [win.id, over.id];
    this.sim.matches.push(match);
    if (this.sim.matches.length > 8) this.sim.matches.splice(0, this.sim.matches.length - 8);
    this.ensureMatches(now);
  }

  private stepMatch(match: MatchState, now: number, dtMs: number) {
    if (match.finished) return;
    const elapsed = clamp(now - match.kickoff, 0, LIVE_MATCH_MS);
    const minute = Math.floor((elapsed / LIVE_MATCH_MS) * 90);
    if (now > match.kickoff) {
      const dMin = (dtMs / LIVE_MATCH_MS) * 90;
      if (this.rng() < (match.homeRate / 90) * dMin) match.homeScore++;
      if (this.rng() < (match.awayRate / 90) * dMin) match.awayScore++;
    }
    const left = (90 - (elapsed / LIVE_MATCH_MS) * 90) / 90;
    const probs = matchProbabilities(match.homeScore, match.awayScore, match.homeRate * left, match.awayRate * left);
    const [winId, ouId] = match.markets;
    for (const id of [winId, ouId]) {
      const m = id ? this.ex.state.markets[id] : undefined;
      if (m?.live && m.status === 'OPEN' && (m.live.homeScore !== match.homeScore || m.live.awayScore !== match.awayScore || m.live.minute !== minute)) {
        this.ex.patchMarket(m.id, { live: { ...m.live, homeScore: match.homeScore, awayScore: match.awayScore, minute } });
      }
    }
    if (winId && this.sim.fair[winId]) this.sim.fair[winId].p = probs.home;
    if (ouId && this.sim.fair[ouId]) this.sim.fair[ouId].p = probs.over25;
    if (now >= match.kickoff + LIVE_MATCH_MS) {
      match.finished = true;
      if (winId) this.ex.resolveMarket(winId, match.homeScore > match.awayScore ? 'YES' : 'NO', now);
      if (ouId) this.ex.resolveMarket(ouId, match.homeScore + match.awayScore >= 3 ? 'YES' : 'NO', now);
    }
  }

  // ── Main loop ──────────────────────────────────────────────────────────────────────────

  tick(now: number, dtMs: number) {
    const dt = dtMs / 1000;
    const k = INTENSITY[this.intensity];

    for (const match of this.sim.matches) this.stepMatch(match, now, dtMs);

    for (const m of Object.values(this.ex.state.markets)) {
      if (m.status !== 'OPEN') continue;
      if (now >= m.closesAt) {
        this.finish(m, now);
        continue;
      }
      const fair = this.sim.fair[m.id];
      if (!fair) continue;
      this.updateFair(m, fair, now, dt);
      this.quote(m, fair, now, k);
      if (this.takers) this.take(m, fair, now, dt, k);
    }

    this.ensureTemplates(now);
    this.ensureUpDown(now);
    this.ensureMatches(now);
    this.topUpBots(now);

    if (now - this.sim.lastSample >= 5_000) {
      this.sim.lastSample = now;
      for (const m of Object.values(this.ex.state.markets)) this.ex.samplePrice(m.id, now);
    }
  }

  private updateFair(m: Market, fair: FairState, now: number, dt: number) {
    const model = fair.model;
    if (model.type === 'walk') {
      let x = logit(clamp(fair.p, 0.01, 0.99));
      const theta = 1 / 3600;
      x += theta * ((fair.mean ?? 0) - x) * dt + (fair.vol ?? 0.4) * 0.012 * Math.sqrt(dt) * gaussian(this.rng);
      if (this.rng() < dt / 900) x += gaussian(this.rng) * 0.35; // occasional "news"
      fair.p = clamp(sigmoid(x), 0.02, 0.98);
    } else if (model.type === 'cryptoThreshold' || model.type === 'updown') {
      const asset = fair.asset!;
      const spot = this.feed.get(asset);
      if (!spot || !fair.strikeUsdCents) return;
      // The strike came from one source (live or simulated); pricing or settling against the other
      // would be meaningless, so void immediately and (for multi-day markets) open a fresh one.
      if (fair.feedSourceAtOpen && spot.source !== fair.feedSourceAtOpen) {
        this.ex.voidMarket(m.id, 'price source changed (live ↔ simulated)', now);
        delete this.sim.fair[m.id];
        delete this.sim.mmOrders[m.id];
        const template = TEMPLATES.find((t) => m.id === t.key || m.id.startsWith(`${t.key}-`));
        if (template && m.kind === 'EVENT') this.spawnTemplate(template, now, false);
        return;
      }
      const secondsLeft = Math.max(0, (m.closesAt - now) / 1000);
      fair.p = clamp(probAbove(spot.usdCents, fair.strikeUsdCents, perSqrtSecond(ANNUAL_VOL[asset]), secondsLeft), 0.02, 0.98);
    }
    // live: updated by stepMatch
  }

  private finish(m: Market, now: number) {
    if (m.kind === 'UPDOWN') return this.settleUpDown(m, now);
    if (m.kind === 'LIVE') return; // stepMatch resolves live markets
    const fair = this.sim.fair[m.id];
    const template = TEMPLATES.find((t) => m.id === t.key || m.id.startsWith(`${t.key}-`));
    if (fair?.model.type === 'cryptoThreshold' && fair.asset && fair.strikeUsdCents) {
      const spot = this.feed.get(fair.asset);
      if (!spot || now - spot.ts > 60_000) this.ex.voidMarket(m.id, 'price feed unavailable at close', now);
      else this.ex.resolveMarket(m.id, spot.usdCents > fair.strikeUsdCents ? 'YES' : 'NO', now);
    } else {
      const outcome: Outcome = this.rng() < (fair?.p ?? 0.5) ? 'YES' : 'NO';
      this.ex.resolveMarket(m.id, outcome, now);
    }
    delete this.sim.fair[m.id];
    delete this.sim.mmOrders[m.id];
    if (template) this.spawnTemplate(template, now, false);
  }

  /** Market makers keep a ladder of quotes around fair value and requote when it moves. */
  private quote(m: Market, fair: FairState, now: number, k: number) {
    const f = fair.p * 100;
    const book = (this.sim.mmOrders[m.id] ??= {});
    MAKERS.forEach((mm, i) => {
      const key = `${m.id}|${mm.id}`;
      const last = this.sim.mmQuotedAt[key];
      const ids = book[mm.id] ?? [];
      const live = ids.filter((id) => {
        const o = this.ex.state.orders[id];
        return o && (o.status === 'OPEN' || o.status === 'PARTIAL');
      });
      const stale = !last || Math.abs(last.p - f) >= 0.6 || now - last.ts > (2500 * (i + 1)) / Math.sqrt(k) || live.length < 4;
      if (!stale) return;
      for (const id of live) {
        try {
          this.ex.cancelOrder(mm.id, id, now);
        } catch {
          /* filled in the meantime */
        }
      }
      const placed: string[] = [];
      const half = m.kind === 'UPDOWN' ? Math.max(1, mm.halfSpread - 1) : mm.halfSpread;
      for (let level = 0; level < 3; level++) {
        const bid = clamp(Math.floor(f - half - level * (i + 1)), 1, 97);
        const ask = clamp(Math.ceil(f + half + level * (i + 1)), bid + 1, 99);
        const size = Math.round(mm.size[0] + this.rng() * (mm.size[1] - mm.size[0]));
        placed.push(...this.placeQuote(mm.id, m.id, 'BID', bid, size, now));
        placed.push(...this.placeQuote(mm.id, m.id, 'ASK', ask, size, now));
      }
      book[mm.id] = placed;
      this.sim.mmQuotedAt[key] = { p: f, ts: now };
    });
  }

  /** Quote one side; uses inventory first (SELL) so makers recycle shares instead of minting forever. */
  private placeQuote(accountId: string, marketId: string, side: 'BID' | 'ASK', yesPrice: number, size: number, now: number): string[] {
    const sellOutcome: Outcome = side === 'BID' ? 'NO' : 'YES';
    const held = this.ex.getPosition(accountId, marketId, sellOutcome)?.shares ?? 0;
    const sellShares = Math.min(held, size);
    const out: string[] = [];
    const tryPlace = (input: Parameters<Exchange['placeOrder']>[1]) => {
      try {
        const r = this.ex.placeOrder(accountId, input, now);
        if (r.order.status === 'OPEN' || r.order.status === 'PARTIAL') out.push(r.order.id);
      } catch (e) {
        if (!isEngineError(e)) throw e;
      }
    };
    if (sellShares > 0) {
      tryPlace({ clientOrderId: cid(accountId), marketId, outcome: sellOutcome, side: 'SELL', type: 'LIMIT', price: sellOutcome === 'YES' ? yesPrice : 100 - yesPrice, shares: sellShares });
    }
    if (size - sellShares > 0) {
      const buyOutcome: Outcome = side === 'BID' ? 'YES' : 'NO';
      tryPlace({ clientOrderId: cid(accountId), marketId, outcome: buyOutcome, side: 'BUY', type: 'LIMIT', price: buyOutcome === 'YES' ? yesPrice : 100 - yesPrice, shares: size - sellShares });
    }
    return out;
  }

  /** Takers send market orders; "informed" ones lean toward fair value. */
  private take(m: Market, fair: FairState, now: number, dt: number, k: number) {
    const rate = (m.kind === 'UPDOWN' || m.kind === 'LIVE' ? 0.5 : 0.12) * k;
    if (this.rng() >= rate * dt) return;
    const taker = TAKERS[Math.floor(this.rng() * TAKERS.length)]!;
    const shown = this.ex.displayPrice(m.id);
    const informed = this.rng() < taker.informed;
    const outcome: Outcome = informed ? (fair.p * 100 > shown ? 'YES' : 'NO') : this.rng() < 0.5 ? 'YES' : 'NO';
    try {
      const pos = this.ex.getPosition(taker.id, m.id, outcome === 'YES' ? 'NO' : 'YES');
      if (pos && pos.shares > 0 && this.rng() < 0.35) {
        // Exit the opposite side instead of buying more.
        this.ex.placeOrder(taker.id, { clientOrderId: cid(taker.id), marketId: m.id, outcome: pos.outcome, side: 'SELL', type: 'MARKET', shares: Math.max(1, Math.ceil(pos.shares * (0.3 + this.rng() * 0.7))) }, now);
      } else {
        const amount = Math.round((5 + this.rng() * 35) * MICRO_PER_USDC);
        this.ex.placeOrder(taker.id, { clientOrderId: cid(taker.id), marketId: m.id, outcome, side: 'BUY', type: 'MARKET', amountMicro: amount }, now);
      }
    } catch (e) {
      if (!isEngineError(e)) throw e;
    }
  }

  private topUpBots(now: number) {
    for (const t of TAKERS) {
      const a = this.ex.state.accounts[t.id];
      if (a && a.cashMicro < 2_000 * MICRO_PER_USDC) this.ex.deposit(t.id, 100_000 * MICRO_PER_USDC, now);
    }
    for (const mm of MAKERS) {
      const a = this.ex.state.accounts[mm.id];
      if (a && a.cashMicro < 50_000 * MICRO_PER_USDC) this.ex.deposit(mm.id, 1_000_000 * MICRO_PER_USDC, now);
    }
  }

  /** Catch up after the tab was closed: settle anything that expired while we were away. */
  catchUp(now: number) {
    for (const m of Object.values(this.ex.state.markets)) {
      if (m.status !== 'OPEN' || now < m.closesAt) continue;
      if (m.kind === 'UPDOWN') {
        // We cannot know the price at a past round end, so the honest outcome is a void + refund.
        this.ex.voidMarket(m.id, 'round ended while PULSE was closed; no price recorded', now);
      } else if (m.kind === 'LIVE') {
        const match = this.sim.matches.find((x) => x.markets.includes(m.id));
        if (match) this.stepMatch(match, Math.max(now, match.kickoff + LIVE_MATCH_MS), 0);
        else this.ex.voidMarket(m.id, 'match state lost', now);
      } else {
        this.finish(m, now);
      }
    }
  }

  // ── Developer controls (demo only) ─────────────────────────────────────────────────────

  forceResolve(marketId: string, outcome: Outcome | 'VOID', now: number) {
    const m = this.ex.getMarket(marketId);
    if (outcome === 'VOID') this.ex.voidMarket(marketId, 'voided from the demo controls', now);
    else this.ex.resolveMarket(marketId, outcome, now);
    delete this.sim.fair[marketId];
    const template = TEMPLATES.find((t) => m.id === t.key || m.id.startsWith(`${t.key}-`));
    if (template && m.kind === 'EVENT') this.spawnTemplate(template, now, false);
  }
}
