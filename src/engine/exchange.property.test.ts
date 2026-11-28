import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkInvariants, Exchange } from './exchange';
import { isEngineError } from './errors';
import type { Outcome, Side } from './types';
import { NOW, makeMarket } from '@/test/fixtures';

/**
 * Property-based tests: generate thousands of random order sequences and assert that the
 * ledger invariants ALWAYS hold, whatever order the requests arrive in.
 *
 *  - Money is conserved (cash + locked + collateral never changes; fees just move to treasury).
 *  - No account ever has negative cash, and locked cash == reservations on live orders.
 *  - YES outstanding == NO outstanding == collateral / $1 in every open market.
 */

const accounts = ['a', 'b', 'c', 'd'] as const;

const action = fc.oneof(
  fc.record({
    kind: fc.constant('limit' as const),
    who: fc.constantFrom(...accounts),
    outcome: fc.constantFrom<Outcome>('YES', 'NO'),
    side: fc.constantFrom<Side>('BUY', 'SELL'),
    price: fc.integer({ min: 1, max: 99 }),
    shares: fc.integer({ min: 1, max: 120 }),
  }),
  fc.record({
    kind: fc.constant('marketBuy' as const),
    who: fc.constantFrom(...accounts),
    outcome: fc.constantFrom<Outcome>('YES', 'NO'),
    amount: fc.integer({ min: 4, max: 50 }),
  }),
  fc.record({
    kind: fc.constant('marketSell' as const),
    who: fc.constantFrom(...accounts),
    outcome: fc.constantFrom<Outcome>('YES', 'NO'),
    shares: fc.integer({ min: 1, max: 60 }),
  }),
  fc.record({ kind: fc.constant('cancel' as const), who: fc.constantFrom(...accounts), pick: fc.nat() }),
);

type Action = typeof action extends fc.Arbitrary<infer T> ? T : never;

function run(actions: Action[], ending: 'none' | 'YES' | 'NO' | 'VOID') {
  const ex = new Exchange();
  ex.addMarket(makeMarket('m', 'Crypto'));
  for (const id of accounts) ex.createAccount(id, id, 200_000_000, { now: NOW });
  const start = checkInvariants(ex.state).totalMicro;
  let i = 0;
  for (const a of actions) {
    const t = NOW + i++;
    try {
      if (a.kind === 'limit') {
        ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: a.side, type: 'LIMIT', price: a.price, shares: a.shares }, t);
      } else if (a.kind === 'marketBuy') {
        ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: 'BUY', type: 'MARKET', amountMicro: a.amount * 1_000_000 }, t);
      } else if (a.kind === 'marketSell') {
        ex.placeOrder(a.who, { clientOrderId: `k${i}`, marketId: 'm', outcome: a.outcome, side: 'SELL', type: 'MARKET', shares: a.shares }, t);
      } else {
        const open = ex.openOrders(a.who);
        if (open.length) ex.cancelOrder(a.who, open[a.pick % open.length]!.id, t);
      }
    } catch (e) {
      // Business-rule rejections are expected; anything else is a bug.
      if (!isEngineError(e) || e.code === 'INTERNAL') throw e;
    }
    const inv = checkInvariants(ex.state);
    if (!inv.ok) return { inv, start };
    if (inv.totalMicro !== start) return { inv: { ...inv, ok: false, problems: [`money not conserved: ${start} → ${inv.totalMicro}`] }, start };
  }
  if (ending === 'VOID') ex.voidMarket('m', 'test', NOW + i);
  else if (ending !== 'none') ex.resolveMarket('m', ending, NOW + i);
  return { inv: checkInvariants(ex.state), start };
}

describe('exchange invariants (property-based)', () => {
  it('hold after every step of any random order flow', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 80 }), (actions) => {
        const { inv, start } = run(actions, 'none');
        expect(inv.problems).toEqual([]);
        expect(inv.totalMicro).toBe(start);
      }),
      { numRuns: 400 },
    );
  });

  it('settlement and voiding conserve money and empty collateral', () => {
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 60 }), fc.constantFrom('YES', 'NO', 'VOID') as fc.Arbitrary<'YES' | 'NO' | 'VOID'>, (actions, ending) => {
        const { inv, start } = run(actions, ending);
        expect(inv.problems).toEqual([]);
        expect(inv.totalMicro).toBe(start);
      }),
      { numRuns: 200 },
    );
  });
});
