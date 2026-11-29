import { ed25519 } from '@noble/curves/ed25519.js';
import { getBase58Decoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import type { Asset, SpotPrice } from '@/sim/simulator';
import { ExchangeCore, type Session } from './core';
import type { PlaceOrderResult } from '@/engine/types';
import type { PortfolioSnapshot, ServerMessage, SignInChallenge, Session as AuthSession } from './protocol';

const T0 = Math.floor(Date.now() / 300_000) * 300_000 + 60_000;

function serverCore() {
  let now = T0;
  const prices: Partial<Record<Asset, SpotPrice>> = {
    BTC: { usdCents: 6_000_000, ts: T0, source: 'simulated' },
    ETH: { usdCents: 250_000, ts: T0, source: 'simulated' },
    SOL: { usdCents: 15_000, ts: T0, source: 'simulated' },
  };
  const core = new ExchangeCore({ mode: 'server', feed: { mode: 'simulated', prices, get: (a) => prices[a] }, now: () => now, seed: 3, signupGrantMicro: 500_000_000 });
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += 250) {
      now += 250;
      for (const p of Object.values(prices)) if (p) p.ts = now;
      core.tick(250);
      core.flush();
    }
  };
  return { core, advance };
}

function client(core: ExchangeCore) {
  const inbox: ServerMessage[] = [];
  const session = core.connect((m) => inbox.push(m));
  let id = 1;
  const call = async <T,>(method: string, params?: unknown): Promise<T> => {
    const rid = id++;
    session.handle({ t: 'rpc', id: rid, method, params });
    for (let i = 0; i < 100; i++) {
      const r = inbox.find((m) => m.t === 'res' && m.id === rid);
      if (r && r.t === 'res') {
        if (r.ok) return r.result as T;
        throw Object.assign(new Error(r.error.message), { code: r.error.code });
      }
      await new Promise((res) => setTimeout(res, 0));
    }
    throw new Error('no response');
  };
  return { session, inbox, call };
}

async function signIn(c: ReturnType<typeof client>) {
  const secret = ed25519.utils.randomSecretKey();
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  const ch = await c.call<SignInChallenge>('authNonce', { address, origin: 'https://pulse.test' });
  const session = await c.call<AuthSession>('authVerify', { address, message: ch.message, signature: Array.from(ed25519.sign(new TextEncoder().encode(ch.message), secret)) });
  return { address, session };
}

const channelMsgs = (inbox: ServerMessage[], channel: string) => inbox.filter((m): m is Extract<ServerMessage, { channel: string }> => 'channel' in m && m.channel === channel);

describe('ExchangeCore in server mode (multi-user)', () => {
  it('refuses trading before sign-in and sends a null account snapshot', async () => {
    const { core } = serverCore();
    const c = client(core);
    c.session.handle({ t: 'sub', channel: 'account' });
    expect(channelMsgs(c.inbox, 'account')[0]).toMatchObject({ t: 'snap', data: null });
    const market = Object.values(core.ex.state.markets).find((m) => m.kind === 'EVENT')!;
    await expect(c.call('placeOrder', { clientOrderId: 'anon-order-1', marketId: market.id, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 5_000_000 })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(core.ex.state.accounts.you).toBeUndefined(); // no demo account on a server
  });

  it('creates an account on first sign-in, binds the connection, and re-sends the account snapshot', async () => {
    const { core } = serverCore();
    const c = client(core);
    c.session.handle({ t: 'sub', channel: 'account' });
    const { address } = await signIn(c);
    expect(c.session.accountId).toBe(address);
    expect(c.inbox.find((m) => m.t === 'authed')).toMatchObject({ accountId: address });
    const snaps = channelMsgs(c.inbox, 'account').filter((m) => m.t === 'snap');
    expect((snaps.at(-1)!.data as PortfolioSnapshot).account.cashMicro).toBe(500_000_000);
  });

  it('matches one user against another and updates both portfolios privately', async () => {
    const { core, advance } = serverCore();
    const alice = client(core);
    const bob = client(core);
    const a = await signIn(alice);
    const b = await signIn(bob);
    for (const c of [alice, bob]) c.session.handle({ t: 'sub', channel: 'account' });
    // A market the bots never quote (no fair value registered), so only humans trade in it.
    const base = Object.values(core.ex.state.markets).find((m) => m.kind === 'EVENT')!;
    const market = { ...structuredClone(base), id: 'humans-only', slug: 'humans-only', createdAt: T0, closesAt: T0 + 86_400_000 };
    core.ex.addMarket(market, []);
    const rest = await alice.call<PlaceOrderResult>('placeOrder', { clientOrderId: 'alice-order-1', marketId: market.id, outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 });
    expect(rest.order.status).toBe('OPEN');
    const take = await bob.call<PlaceOrderResult>('placeOrder', { clientOrderId: 'bob-order-1', marketId: market.id, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 20 });
    expect(take.order.status).toBe('FILLED');
    const trade = core.ex.state.trades[market.id]![0]!;
    expect(trade).toMatchObject({ makerAccountId: a.address, takerAccountId: b.address, kind: 'MINT', yesPrice: 60, shares: 20 });
    advance(250);
    const aliceDeltas = channelMsgs(alice.inbox, 'account').filter((m) => m.t === 'delta');
    const bobDeltas = channelMsgs(bob.inbox, 'account').filter((m) => m.t === 'delta');
    expect(aliceDeltas.length).toBeGreaterThan(0);
    expect(bobDeltas.length).toBeGreaterThan(0);
    // The maker (Alice) is told explicitly that her resting order filled; the taker is not.
    const makerFills = aliceDeltas.flatMap((d) => (d.data as { makerFills?: { orderId: string; shares: number }[] }).makerFills ?? []);
    expect(makerFills).toEqual([expect.objectContaining({ orderId: rest.order.id, shares: 20, price: 40, outcome: 'NO', filledShares: 20, orderShares: 20 })]);
    expect(bobDeltas.flatMap((d) => (d.data as { makerFills?: unknown[] }).makerFills ?? [])).toEqual([]);
    // Privacy: no delta for one user ever carries the other's account.
    for (const d of aliceDeltas) expect((d.data as { account?: { id: string } }).account?.id ?? a.address).toBe(a.address);
    for (const d of bobDeltas) expect((d.data as { account?: { id: string } }).account?.id ?? b.address).toBe(b.address);
    expect(core.invariants().problems).toEqual([]);
  });

  it('cannot cancel another user’s order', async () => {
    const { core } = serverCore();
    const alice = client(core);
    const mallory = client(core);
    await signIn(alice);
    await signIn(mallory);
    const market = Object.values(core.ex.state.markets).find((m) => m.kind === 'EVENT')!;
    const r = await alice.call<PlaceOrderResult>('placeOrder', { clientOrderId: 'alice-order-2', marketId: market.id, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 2, shares: 250 });
    await expect(mallory.call('cancelOrder', { orderId: r.order.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('fans the same book delta out to every subscriber with independent sequence numbers', async () => {
    const { core, advance } = serverCore();
    const market = Object.values(core.ex.state.markets).find((m) => m.kind === 'UPDOWN')!;
    const one = client(core);
    one.session.handle({ t: 'sub', channel: `book:${market.id}` });
    advance(1000);
    const two = client(core); // subscribes later
    two.session.handle({ t: 'sub', channel: `book:${market.id}` });
    advance(3000);
    for (const c of [one, two]) {
      const msgs = channelMsgs(c.inbox, `book:${market.id}`);
      expect(msgs[0]!.t).toBe('snap');
      msgs.forEach((m, i) => expect(m.seq).toBe(i + 1));
    }
  });

  it('rejects malformed messages with BAD_REQUEST and counts them', () => {
    const { core } = serverCore();
    const c = client(core);
    c.session.handle({ t: 'rpc', id: 7, method: 'placeOrder', params: { clientOrderId: 'x' } });
    c.session.handle({ t: 'nope' });
    c.session.handle({ t: 'sub', channel: 'book:../../etc' });
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        expect(core.metrics.invalidMessages.get()).toBe(2);
        const res = c.inbox.find((m) => m.t === 'res' && m.id === 7);
        expect(res).toMatchObject({ ok: false });
        resolve();
      }, 10),
    );
  });

  it('forbids demo controls on a server unless enabled', async () => {
    const { core } = serverCore();
    const c = client(core);
    await expect(c.call('setIntensity', { intensity: 'stress' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('limits demo deposits to $2,000 per 24h per account', async () => {
    const { core } = serverCore();
    const c = client(core);
    await signIn(c);
    await c.call('deposit', { amountMicro: 1_500_000_000 });
    await expect(c.call('deposit', { amountMicro: 600_000_000 })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('a disconnected session stops receiving and releases its subscriptions', () => {
    const { core, advance } = serverCore();
    const c = client(core);
    const market = Object.values(core.ex.state.markets).find((m) => m.kind === 'UPDOWN')!;
    c.session.handle({ t: 'sub', channel: `book:${market.id}` });
    core.disconnect(c.session as Session);
    const n = c.inbox.length;
    advance(2000);
    expect(c.inbox.length).toBe(n);
    expect(core.metrics.sessions.get()).toBe(0);
  });
});
