import { ed25519 } from '@noble/curves/ed25519.js';
import { getBase58Decoder } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { USER_ID } from '@/sim/simulator';
import type { Asset, SpotPrice } from '@/sim/simulator';
import type { ServerMessage, PortfolioSnapshot, MarketSummary, SignInChallenge, Session, Receipt } from './protocol';
import { ExchangeServer } from './server';
import { MEMO_PROGRAM_ID, type FetchLike } from './receipts';
import { parseUsdToCents } from './feed';

// Deterministic clock: one minute into a 5-minute Up/Down round. (Rounds deliberately don't open
// within 20s of a boundary, so tests using the wall clock were timing-dependent.)
const T0 = Math.floor(Date.now() / 300_000) * 300_000 + 60_000;

function stubFeed() {
  const prices: Partial<Record<Asset, SpotPrice>> = {
    BTC: { usdCents: 9_600_000, ts: T0, source: 'simulated' },
    ETH: { usdCents: 350_000, ts: T0, source: 'simulated' },
    SOL: { usdCents: 18_000, ts: T0, source: 'simulated' },
  };
  return { mode: 'simulated' as const, prices, get: (a: Asset) => prices[a] };
}

function makeServer(opts: { fetchImpl?: FetchLike } = {}) {
  const sent: ServerMessage[] = [];
  let now = T0;
  const feed = stubFeed();
  const server = new ExchangeServer({ send: (m) => sent.push(m), feed, now: () => now, seed: 7, ...opts });
  const advance = (ms: number) => {
    for (let t = 0; t < ms; t += 250) {
      now += 250;
      for (const p of Object.values(feed.prices)) if (p) p.ts = now;
      server.tick(250);
      server.flush(); // the worker flushes on a 100ms cadence; once per tick is close enough here
    }
  };
  let id = 1;
  const call = async <T,>(method: string, params?: unknown): Promise<T> => {
    const rid = id++;
    server.handle({ t: 'rpc', id: rid, method: method as never, params });
    for (let i = 0; i < 50; i++) {
      const res = sent.find((m) => m.t === 'res' && m.id === rid);
      if (res && res.t === 'res') {
        if (res.ok) return res.result as T;
        throw Object.assign(new Error(res.error.message), { code: res.error.code });
      }
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error('no response');
  };
  return { server, sent, advance, call, now: () => now };
}

describe('ExchangeServer', () => {
  it('boots a full market catalog with bot liquidity', async () => {
    const { advance, call } = makeServer();
    advance(5_000);
    const markets = await call<MarketSummary[]>('listMarkets');
    const kinds = new Set(markets.map((m) => m.market.kind));
    expect(kinds).toEqual(new Set(['EVENT', 'LIVE', 'UPDOWN']));
    const withBook = markets.filter((m) => m.ticker.bid !== undefined && m.ticker.ask !== undefined);
    expect(withBook.length).toBeGreaterThan(10);
  });

  it('keeps ledger invariants during an hour of simulated bot trading, rounds and matches', () => {
    const { server, advance } = makeServer();
    for (let i = 0; i < 12; i++) {
      advance(5 * 60_000);
      const inv = server.invariants();
      expect(inv.problems).toEqual([]);
    }
    const resolved = Object.values(server.ex.state.markets).filter((m) => m.status === 'RESOLVED' || m.status === 'VOID');
    expect(resolved.some((m) => m.kind === 'UPDOWN')).toBe(true);
    expect(resolved.some((m) => m.kind === 'LIVE')).toBe(true);
  }, 60_000);

  it('streams snapshot then strictly sequential deltas per channel', () => {
    const { server, sent, advance } = makeServer();
    const marketId = Object.values(server.ex.state.markets).find((m) => m.kind === 'UPDOWN')!.id;
    server.handle({ t: 'sub', channel: `book:${marketId}` });
    server.handle({ t: 'sub', channel: 'ticker' });
    advance(10_000);
    for (const channel of [`book:${marketId}`, 'ticker']) {
      const msgs = sent.filter((m): m is Extract<ServerMessage, { channel: string }> => 'channel' in m && m.channel === channel);
      expect(msgs[0]!.t).toBe('snap');
      expect(msgs.length).toBeGreaterThan(3);
      msgs.forEach((m, i) => expect(m.seq).toBe(i + 1));
    }
  });

  it('batches: at most one delta per channel per flush', () => {
    const { server, sent, advance } = makeServer();
    server.handle({ t: 'sub', channel: 'ticker' });
    advance(250);
    const before = sent.length;
    for (let i = 0; i < 20; i++) server.tick(250); // many engine changes
    server.flush();
    const tickerDeltas = sent.slice(before).filter((m) => 'channel' in m && m.channel === 'ticker' && m.t === 'delta');
    expect(tickerDeltas.length).toBe(1);
  });

  it('places a user order via RPC and pushes it on the account channel', async () => {
    const { server, sent, advance, call } = makeServer();
    advance(3_000);
    server.handle({ t: 'sub', channel: 'account' });
    const market = Object.values(server.ex.state.markets).find((m) => m.kind === 'EVENT' && m.status === 'OPEN')!;
    const res = await call<{ order: { status: string } }>('placeOrder', {
      clientOrderId: 'test-order-0001',
      marketId: market.id,
      outcome: 'YES',
      side: 'BUY',
      type: 'MARKET',
      amountMicro: 10_000_000,
    });
    expect(res.order.status).toBe('FILLED');
    server.flush();
    const delta = sent.filter((m) => 'channel' in m && m.channel === 'account' && m.t === 'delta').at(-1);
    expect(delta).toBeDefined();
    const portfolio = await call<PortfolioSnapshot>('getPortfolio');
    expect(portfolio.positions.find((p) => p.marketId === market.id)?.bucket).toBe('ACTIVE');
    expect(server.invariants().problems).toEqual([]);
  });

  it('rate-limits order spam', async () => {
    const { server, advance, call } = makeServer();
    advance(1_000);
    const market = Object.values(server.ex.state.markets).find((m) => m.kind === 'EVENT')!;
    const codes: string[] = [];
    for (let i = 0; i < 20; i++) {
      try {
        await call('placeOrder', { clientOrderId: `spam-order-${i}-xx`, marketId: market.id, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 2, shares: 300 });
      } catch (e) {
        codes.push((e as { code: string }).code);
      }
    }
    expect(codes).toContain('RATE_LIMITED');
  });
});

describe('wallet sign-in (SIWS-style)', () => {
  const secret = ed25519.utils.randomSecretKey();
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  const sign = (msg: string) => Array.from(ed25519.sign(new TextEncoder().encode(msg), secret));

  it('issues a server-built challenge and verifies a valid signature', async () => {
    const { call } = makeServer();
    const ch = await call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    expect(ch.message).toContain(address);
    expect(ch.message).toContain(`Nonce: ${ch.nonce}`);
    const session = await call<Session>('authVerify', { address, message: ch.message, signature: sign(ch.message) });
    expect(session.address).toBe(address);
    expect(await call('authSession', { token: session.token })).toMatchObject({ address });
  });

  it('rejects replay of a used nonce', async () => {
    const { call } = makeServer();
    const ch = await call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    await call('authVerify', { address, message: ch.message, signature: sign(ch.message) });
    await expect(call('authVerify', { address, message: ch.message, signature: sign(ch.message) })).rejects.toMatchObject({ code: 'AUTH_NONCE_INVALID' });
  });

  it('rejects a tampered message and a wrong-key signature', async () => {
    const { call } = makeServer();
    let ch = await call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    const tampered = ch.message.replace('Version: 1', 'Version: 2');
    await expect(call('authVerify', { address, message: tampered, signature: sign(tampered) })).rejects.toMatchObject({ code: 'AUTH_MESSAGE_INVALID' });
    ch = await call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    const other = ed25519.utils.randomSecretKey();
    const badSig = Array.from(ed25519.sign(new TextEncoder().encode(ch.message), other));
    await expect(call('authVerify', { address, message: ch.message, signature: badSig })).rejects.toMatchObject({ code: 'AUTH_SIGNATURE_INVALID' });
  });

  it('rejects expired challenges', async () => {
    const { call, advance } = makeServer();
    const ch = await call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    advance(5 * 60_000 + 1_000);
    await expect(call('authVerify', { address, message: ch.message, signature: sign(ch.message) })).rejects.toMatchObject({ code: 'AUTH_NONCE_INVALID' });
  });
});

describe('Devnet receipts', () => {
  const secret = ed25519.utils.randomSecretKey();
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  const sig = '5'.repeat(88);

  async function signedInWithTrade(fetchImpl: FetchLike) {
    const ctx = makeServer({ fetchImpl });
    ctx.advance(3_000);
    const ch = await ctx.call<SignInChallenge>('authNonce', { address, origin: 'https://example.test' });
    const session = await ctx.call<Session>('authVerify', { address, message: ch.message, signature: Array.from(ed25519.sign(new TextEncoder().encode(ch.message), secret)) });
    const market = Object.values(ctx.server.ex.state.markets).find((m) => m.kind === 'EVENT' && m.status === 'OPEN')!;
    await ctx.call('placeOrder', { clientOrderId: 'receipt-order-1', marketId: market.id, outcome: 'YES', side: 'BUY', type: 'MARKET', amountMicro: 10_000_000 });
    const trade = ctx.server.ex.state.trades[market.id]!.filter((t) => t.takerAccountId === USER_ID).at(-1)!;
    const payload = await ctx.call<{ memo: string }>('receiptPayload', { tradeId: trade.id });
    return { ...ctx, session, trade, memo: payload.memo };
  }

  const okFetch = (memo: () => string, signer = address): FetchLike => async () => ({
    ok: true,
    json: async () => ({
      result: {
        slot: 123,
        blockTime: 1_700_000_000,
        meta: { err: null },
        transaction: { message: { accountKeys: [{ pubkey: signer, signer: true }], instructions: [{ programId: MEMO_PROGRAM_ID, parsed: memo() }] } },
      },
    }),
  });

  it('verifies a matching memo transaction and rejects duplicates', async () => {
    let memo = '';
    const ctx = await signedInWithTrade(okFetch(() => memo));
    memo = ctx.memo;
    const r = await ctx.call<Receipt>('registerReceipt', { token: ctx.session.token, tradeId: ctx.trade.id, signature: sig });
    expect(r.status).toBe('VERIFIED');
    expect(r.slot).toBe(123);
    await expect(ctx.call('registerReceipt', { token: ctx.session.token, tradeId: ctx.trade.id, signature: sig })).rejects.toMatchObject({ code: 'RECEIPT_DUPLICATE' });
  });

  it('fails verification when the memo does not match the trade', async () => {
    const ctx = await signedInWithTrade(okFetch(() => 'PULSE receipt v1 | trade x | sha256 deadbeef'));
    const r = await ctx.call<Receipt>('registerReceipt', { token: ctx.session.token, tradeId: ctx.trade.id, signature: sig });
    expect(r.status).toBe('FAILED');
  });

  it('fails verification when signed by a different wallet', async () => {
    let memo = '';
    const ctx = await signedInWithTrade(okFetch(() => memo, '11111111111111111111111111111111'));
    memo = ctx.memo;
    const r = await ctx.call<Receipt>('registerReceipt', { token: ctx.session.token, tradeId: ctx.trade.id, signature: sig });
    expect(r.status).toBe('FAILED');
    expect(r.error).toMatch(/not signed by your wallet/);
  });

  it('requires a wallet session', async () => {
    const ctx = await signedInWithTrade(okFetch(() => ''));
    await expect(ctx.call('registerReceipt', { token: 'nope', tradeId: ctx.trade.id, signature: sig })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('feed parsing', () => {
  it('parses decimal price strings into integer cents', () => {
    expect(parseUsdToCents('97123.45')).toBe(9_712_345);
    expect(parseUsdToCents('3500')).toBe(350_000);
    expect(parseUsdToCents('0.016')).toBe(2);
    expect(parseUsdToCents('abc')).toBeUndefined();
  });
});
