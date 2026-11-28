import { Exchange } from '@/engine/exchange';
import type { DisplayCategory, Market } from '@/engine/types';

export const NOW = 1_800_000_000_000;

export function makeMarket(id: string, category: DisplayCategory = 'Crypto', overrides: Partial<Market> = {}): Market {
  return {
    id,
    slug: id,
    question: `Test market ${id}?`,
    description: 'Test',
    category,
    kind: 'EVENT',
    status: 'OPEN',
    createdAt: NOW - 1000,
    closesAt: NOW + 86_400_000,
    resolution: { source: 'Test source', rules: 'Test rules', edgeCases: 'None' },
    yesLabel: 'Yes',
    noLabel: 'No',
    tags: [],
    ...overrides,
  };
}

/** Exchange with one market and three funded accounts ($1,000 each). */
export function setup(category: DisplayCategory = 'Crypto') {
  const ex = new Exchange();
  ex.addMarket(makeMarket('m1', category));
  for (const id of ['alice', 'bob', 'carol']) ex.createAccount(id, id, 1_000_000_000, { now: NOW });
  ex.drainEvents();
  return ex;
}

let n = 0;
export const cid = () => `c${++n}`;
