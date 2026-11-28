import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkInvariants, Exchange, TREASURY_ID, type Command, type JournalEntry, type LedgerAccount } from './exchange';
import { EngineError, isEngineError } from './errors';
import type { Outcome, Side } from './types';
import { NOW, makeMarket, setup } from '@/test/fixtures';

/**
 * Ledger, determinism and recovery.
 *
 * Every balance change goes through Exchange.move(), which journals a transfer between two ledger
 * accounts. These tests rebuild balances from the journal alone and compare them to the stored
 * balances, replay the command log into a fresh engine, and simulate a crash at a random point.
 */

const ACCOUNTS = ['a', 'b', 'c', 'd'] as const;
const action = fc.oneof(
  fc.record({ kind: fc.constant('limit' as const), who: fc.constantFrom(...ACCOUNTS), outcome: fc.constantFrom<Outcome>('YES', 'NO'), side: fc.constantFrom<Side>('BUY', 'SELL'), price: fc.integer({ min: 1, max: 99 }), shares: fc.integer({ min: 1, max: 120 }) }),
  fc.record({ kind: fc.constant('marketBuy' as const), who: fc.constantFrom(...ACCOUNTS), outcome: fc.constantFrom<Outcome>('YES', 'NO'), amount: fc.integer({ min: 4, max: 50 }) }),
  fc.record({ kind: fc.constant('marketSell' as const), who: fc.constantFrom(...ACCOUNTS), outcome: fc.constantFrom<Outcome>('YES', 'NO'), shares: fc.integer({ min: 1, max: 60 }) }),
  fc.record({ kind: fc.constant('cancel' as const), who: fc.constantFrom(...ACCOUNTS), pick: fc.nat() }),
  fc.record({ kind: fc.constant('replace' as const), who: fc.constantFrom(...ACCOUNTS), pick: fc.nat(), price: fc.integer({ min: 1, max: 99 }), shares: fc.integer({ min: 1, max: 120 }) }),
  fc.record({ kind: fc.constant('deposit' as const), who: fc.constantFrom(...ACCOUNTS), amount: fc.integer({ min: 1, max: 500 }) }),
);
type Action = typeof action extends fc.Arbitrary<infer T> ? T : never;

function step(ex: Exchange, a: Action, i: number) {
  const t = NOW + i;
  try {
    if (a.kind === 'limit') ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: a.side, type: 'LIMIT', price: a.price, shares: a.shares }, t);
    else if (a.kind === 'marketBuy') ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: 'BUY', type: 'MARKET', amountMicro: a.amount * 1_000_000 }, t);
    else if (a.kind === 'marketSell') ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: 'SELL', type: 'MARKET', shares: a.shares }, t);
    else if (a.kind === 'deposit') ex.deposit(a.who, a.amount * 1_000_000, t);
    else {
      const open = ex.openOrders(a.who);
      if (!open.length) return;
      const o = open[a.pick % open.length]!;
      if (a.kind === 'cancel') ex.cancelOrder(a.who, o.id, t);
      else ex.replaceOrder(a.who, o.id, { clientOrderId: `r${i}`, price: a.price, shares: a.shares }, t);
    }
  } catch (e) {
    if (!isEngineError(e) || e.code === 'INTERNAL') throw e;
  }
}

function fresh(hooks: ConstructorParameters<typeof Exchange>[1] = {}) {
  const ex = new Exchange(undefined, hooks);
  ex.addMarket(makeMarket('m', 'Football'), []);
  for (const id of ACCOUNTS) ex.createAccount(id, id, 150_000_000, { now: NOW });
  return ex;
}

/** Rebuild every ledger balance from journal entries alone. */
function balancesFromJournal(entries: JournalEntry[]) {
  const b = new Map<LedgerAccount, number>();
  for (const e of entries) {
    b.set(e.from, (b.get(e.from) ?? 0) - e.amountMicro);
    b.set(e.to, (b.get(e.to) ?? 0) + e.amountMicro);
  }
  return b;
}

describe('double-entry journal', () => {
  it('reconciles exactly with stored balances after any random order flow and settlement', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 70 }), fc.constantFrom<'none' | 'YES' | 'NO' | 'VOID'>('none', 'YES', 'NO', 'VOID'), (actions, ending) => {
        const journal: JournalEntry[] = [];
        const ex = fresh({ onJournal: (e) => journal.push(...e) });
        actions.forEach((a, i) => step(ex, a, i));
        if (ending === 'VOID') ex.voidMarket('m', 'test', NOW + 1e6);
        else if (ending !== 'none') ex.resolveMarket('m', ending, NOW + 1e6);

        const derived = balancesFromJournal(journal);
        for (const acc of Object.values(ex.state.accounts)) {
          expect(derived.get(`cash:${acc.id}`) ?? 0).toBe(acc.cashMicro);
          expect(derived.get(`locked:${acc.id}`) ?? 0).toBe(acc.lockedMicro);
        }
        expect(derived.get('collateral:m') ?? 0).toBe(ex.state.collateralMicro.m);
        expect(derived.get('world') ?? 0).toBe(-ex.state.depositedMicro);
        expect(derived.get('clearing') ?? 0).toBe(0);

        // Fees are journaled exactly once per fill, and equal what the trades record.
        const tradeFees = ex.state.trades.m!.reduce((s, t) => s + t.makerFeeMicro + t.takerFeeMicro, 0);
        const journalFees = journal.filter((e) => e.reason === 'fee').reduce((s, e) => s + e.amountMicro, 0);
        if (ex.state.trades.m!.length < 300) expect(journalFees).toBe(tradeFees); // tape keeps the last 300

        expect(checkInvariants(ex.state).problems).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });

  it('records nothing for a rejected command', () => {
    const journal: JournalEntry[] = [];
    const ex = setup();
    ex.setHooks({ onJournal: (e) => journal.push(...e) });
    expect(() => ex.placeOrder('alice', { clientOrderId: 'x1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 100_000 }, NOW)).toThrow(EngineError);
    expect(journal).toEqual([]);
    expect(ex.drainEvents()).toEqual([]);
  });

  it('journals a mint trade as balanced transfers through clearing', () => {
    const journal: JournalEntry[] = [];
    const ex = setup('Politics');
    ex.setHooks({ onJournal: (e) => journal.push(...e) });
    ex.placeOrder('alice', { clientOrderId: 'm1a', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 60, shares: 10 }, NOW);
    ex.placeOrder('bob', { clientOrderId: 'm1b', marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 40, shares: 10 }, NOW);
    const trade = ex.state.trades.m1![0]!;
    const t = journal.filter((e) => e.txn === trade.id);
    expect(t.map((e) => e.reason)).toEqual(expect.arrayContaining(['fill', 'fill', 'mint', 'fee']));
    const clearingNet = t.reduce((s, e) => s + (e.to === 'clearing' ? e.amountMicro : 0) - (e.from === 'clearing' ? e.amountMicro : 0), 0);
    expect(clearingNet).toBe(0);
    expect(t.find((e) => e.reason === 'mint')).toMatchObject({ from: 'clearing', to: 'collateral:m1', amountMicro: 10_000_000 });
    expect(t.find((e) => e.reason === 'fee')).toMatchObject({ to: `cash:${TREASURY_ID}`, amountMicro: trade.makerFeeMicro + trade.takerFeeMicro });
  });
});

describe('determinism and recovery', () => {
  it('replaying the command log reproduces the exact state', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 60 }), (actions) => {
        const log: Command[] = [];
        const ex = fresh({ onCommand: (c) => log.push(JSON.parse(JSON.stringify(c)) as Command) });
        actions.forEach((a, i) => step(ex, a, i));
        ex.resolveMarket('m', 'YES', NOW + 1e6);

        const replay = new Exchange();
        for (const c of log) replay.apply(c);
        expect(JSON.stringify(replay.state)).toBe(JSON.stringify(ex.state));
      }),
      { numRuns: 200 },
    );
  });

  it('a crash at any point recovers to the same state from snapshot + remaining log', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 2, maxLength: 60 }), fc.double({ min: 0, max: 1, noNaN: true }), (actions, cut) => {
        const log: Command[] = [];
        const ex = fresh({ onCommand: (c) => log.push(JSON.parse(JSON.stringify(c)) as Command) });
        const k = Math.floor(actions.length * cut);
        actions.slice(0, k).forEach((a, i) => step(ex, a, i));
        // "Crash": persist a checkpoint as JSON, then keep running and logging.
        const checkpoint = JSON.stringify(ex.state);
        const checkpointSeq = ex.state.commandSeq;
        actions.slice(k).forEach((a, i) => step(ex, a, k + i));

        const recovered = new Exchange(JSON.parse(checkpoint));
        for (const c of log.slice(checkpointSeq)) recovered.apply(c);
        expect(JSON.stringify(recovered.state)).toBe(JSON.stringify(ex.state));
        expect(checkInvariants(recovered.state).problems).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it('the same order sequence always produces the same trades', () => {
    const run = () => {
      const ex = fresh();
      const rng = fc.sample(fc.array(action, { minLength: 80, maxLength: 80 }), { seed: 1234, numRuns: 1 })[0]!;
      rng.forEach((a, i) => step(ex, a, i));
      return JSON.stringify(ex.state.trades.m);
    };
    expect(run()).toBe(run());
  });
});

describe('replaceOrder (atomic cancel/replace)', () => {
  it('moves a resting order to a new price and re-reserves exactly', () => {
    const ex = setup('Politics');
    const { order } = ex.placeOrder('alice', { clientOrderId: 'o1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 50 }, NOW);
    const r = ex.replaceOrder('alice', order.id, { clientOrderId: 'o2', price: 45 }, NOW + 1);
    expect(r.cancelled.status).toBe('CANCELLED');
    expect(r.placed.order).toMatchObject({ price: 45, shares: 50, status: 'OPEN' });
    expect(ex.bookSnapshot('m1').bids).toEqual([{ price: 45, shares: 50, orders: 1 }]);
    expect(ex.getAccount('alice').lockedMicro).toBe(r.placed.order.reservedMicro);
    expect(checkInvariants(ex.state).problems).toEqual([]);
  });

  it('a replacement that crosses executes immediately', () => {
    const ex = setup();
    ex.placeOrder('bob', { clientOrderId: 'b1', marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 45, shares: 20 }, NOW); // ask YES 55
    const { order } = ex.placeOrder('alice', { clientOrderId: 'a1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 50, shares: 20 }, NOW);
    const r = ex.replaceOrder('alice', order.id, { clientOrderId: 'a2', price: 55 }, NOW + 1);
    expect(r.placed.order.status).toBe('FILLED');
    expect(r.placed.fills[0]?.price).toBe(55);
  });

  it('rolls back completely if the replacement is rejected, keeping queue priority', () => {
    const ex = setup();
    ex.createAccount('dave', 'dave', 12_000_000, { now: NOW });
    const first = ex.placeOrder('dave', { clientOrderId: 'd1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW).order;
    ex.placeOrder('alice', { clientOrderId: 'a1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW + 1);
    const before = JSON.stringify(ex.state);
    // 25 shares @ 48¢ needs ~$12.30 incl. fee reserve > dave's $12 → rejected
    expect(() => ex.replaceOrder('dave', first.id, { clientOrderId: 'd2', price: 48, shares: 25 }, NOW + 2)).toThrow(/Insufficient USDC/);
    expect(JSON.stringify(ex.state)).toBe(before);
    expect(ex.state.books.m1!.bids[40]![0]).toBe(first.id); // still first in the queue
  });

  it('is idempotent on the replacement key and rejects replacing filled orders', () => {
    const ex = setup();
    const { order } = ex.placeOrder('alice', { clientOrderId: 'a1', marketId: 'm1', outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 40, shares: 20 }, NOW);
    const r1 = ex.replaceOrder('alice', order.id, { clientOrderId: 'a2', price: 41 }, NOW);
    const r2 = ex.replaceOrder('alice', order.id, { clientOrderId: 'a2', price: 41 }, NOW);
    expect(r2.placed.duplicate).toBe(true);
    expect(r2.placed.order.id).toBe(r1.placed.order.id);
    expect(ex.openOrders('alice')).toHaveLength(1);
    ex.placeOrder('bob', { clientOrderId: 'b1', marketId: 'm1', outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 59, shares: 20 }, NOW);
    expect(() => ex.replaceOrder('alice', r1.placed.order.id, { clientOrderId: 'a3', price: 42 }, NOW)).toThrow(/can no longer be cancelled/);
    expect(() => ex.replaceOrder('bob', r1.placed.order.id, { clientOrderId: 'b2', price: 42 }, NOW)).toThrow(/your own/);
  });
});
