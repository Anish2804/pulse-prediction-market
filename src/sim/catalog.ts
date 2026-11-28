import type { DisplayCategory, Market, Resolution } from '@/engine/types';

/**
 * Market templates for the simulation.
 *
 * Every non-crypto market uses FICTIONAL teams, leagues and places on purpose: PULSE must never
 * look like it reports real-world results. Crypto markets reference real assets because their
 * fair value is driven by a real public price feed; their resolution is still simulated.
 */

export type FairModel =
  | { type: 'walk'; mean: number; vol: number }
  | { type: 'cryptoThreshold'; asset: 'BTC' | 'ETH' | 'SOL'; strikeFactor: number };

export interface MarketTemplate {
  key: string;
  question: string;
  description: string;
  category: DisplayCategory;
  /** Days from launch until trading closes. */
  days: number;
  tags: string[];
  model: FairModel;
  resolution: Resolution;
  trending?: boolean;
}

const simSource = (what: string): Resolution['source'] => `Simulated data source (${what}). PULSE generates this outcome; it is not a real-world result.`;

export const TEMPLATES: MarketTemplate[] = [
  {
    key: 'btc-above',
    question: 'Will Bitcoin trade above {strike} at close?',
    description: 'Resolves YES if the BTC-USD reference price is above the strike when this market closes.',
    category: 'Crypto',
    days: 3,
    tags: ['BTC', 'Price'],
    model: { type: 'cryptoThreshold', asset: 'BTC', strikeFactor: 1.02 },
    trending: true,
    resolution: {
      source: 'BTC-USD spot from the PULSE price feed (Coinbase public ticker when reachable, otherwise a labelled simulated feed).',
      rules: 'YES if the last feed price at close is strictly above the strike. Otherwise NO.',
      edgeCases: 'If the feed has no price within 60 seconds of close, the market is voided and all stakes are refunded.',
    },
  },
  {
    key: 'eth-above',
    question: 'Will Ethereum trade above {strike} at close?',
    description: 'Resolves YES if the ETH-USD reference price is above the strike when this market closes.',
    category: 'Crypto',
    days: 2,
    tags: ['ETH', 'Price'],
    model: { type: 'cryptoThreshold', asset: 'ETH', strikeFactor: 0.98 },
    trending: true,
    resolution: {
      source: 'ETH-USD spot from the PULSE price feed (Coinbase public ticker when reachable, otherwise a labelled simulated feed).',
      rules: 'YES if the last feed price at close is strictly above the strike. Otherwise NO.',
      edgeCases: 'If the feed has no price within 60 seconds of close, the market is voided and all stakes are refunded.',
    },
  },
  {
    key: 'sol-above',
    question: 'Will Solana trade above {strike} at close?',
    description: 'Resolves YES if the SOL-USD reference price is above the strike when this market closes.',
    category: 'Crypto',
    days: 4,
    tags: ['SOL', 'Price'],
    model: { type: 'cryptoThreshold', asset: 'SOL', strikeFactor: 1.05 },
    resolution: {
      source: 'SOL-USD spot from the PULSE price feed (Coinbase public ticker when reachable, otherwise a labelled simulated feed).',
      rules: 'YES if the last feed price at close is strictly above the strike. Otherwise NO.',
      edgeCases: 'If the feed has no price within 60 seconds of close, the market is voided and all stakes are refunded.',
    },
  },
  {
    key: 'pl-title',
    question: 'Will Northbridge FC finish top of the Meridian League this season?',
    description: 'Fictional league used for the simulation.',
    category: 'Football',
    days: 6,
    tags: ['Meridian League'],
    model: { type: 'walk', mean: 0.41, vol: 0.5 },
    trending: true,
    resolution: { source: simSource('Meridian League final table'), rules: 'YES if Northbridge FC is first in the final table.', edgeCases: 'If the season is abandoned, the market is voided and stakes are refunded.' },
  },
  {
    key: 'harbor-derby',
    question: 'Will Harbor City beat Kingsgate United on Saturday?',
    description: 'Fictional fixture. A draw resolves NO.',
    category: 'Football',
    days: 2,
    tags: ['Meridian League', 'Match'],
    model: { type: 'walk', mean: 0.46, vol: 0.6 },
    resolution: { source: simSource('official match report'), rules: 'YES if Harbor City wins in regular time. Draw or loss resolves NO.', edgeCases: 'Postponed beyond 48 hours: voided, stakes refunded.' },
  },
  {
    key: 'golden-boot',
    question: 'Will R. Okafor score 25+ league goals this season?',
    description: 'Fictional player in a fictional league.',
    category: 'Football',
    days: 5,
    tags: ['Players'],
    model: { type: 'walk', mean: 0.33, vol: 0.5 },
    resolution: { source: simSource('league statistics'), rules: 'YES if the official tally is 25 or more.', edgeCases: 'Season abandoned: voided.' },
  },
  {
    key: 'cricket-final',
    question: 'Will the Coastal Strikers win the Summer Cup final?',
    description: 'Fictional T20 competition.',
    category: 'Cricket',
    days: 3,
    tags: ['T20', 'Final'],
    model: { type: 'walk', mean: 0.55, vol: 0.55 },
    trending: true,
    resolution: { source: simSource('match scorecard'), rules: 'YES if the Coastal Strikers win, including via super over.', edgeCases: 'No result / washout: voided, stakes refunded.' },
  },
  {
    key: 'cricket-century',
    question: 'Will a century be scored in the Highland vs Riverside Test?',
    description: 'Fictional Test match.',
    category: 'Cricket',
    days: 4,
    tags: ['Test'],
    model: { type: 'walk', mean: 0.62, vol: 0.45 },
    resolution: { source: simSource('match scorecard'), rules: 'YES if any batter scores 100+ in a single innings.', edgeCases: 'Match abandoned before a ball is bowled: voided.' },
  },
  {
    key: 'cricket-total',
    question: 'Will the Coastal Strikers post 180+ in their first innings?',
    description: 'Fictional T20 match. Over / under style total.',
    category: 'Cricket',
    days: 1,
    tags: ['T20', 'Totals'],
    model: { type: 'walk', mean: 0.38, vol: 0.6 },
    resolution: { source: simSource('match scorecard'), rules: 'YES if the first-innings total is 180 or more.', edgeCases: 'Reduced-overs match: voided.' },
  },
  {
    key: 'calderra-election',
    question: 'Will the Unity Party win a majority in the Calderra election?',
    description: 'Calderra is a fictional country used for the simulation.',
    category: 'Politics',
    days: 7,
    tags: ['Elections'],
    model: { type: 'walk', mean: 0.52, vol: 0.35 },
    trending: true,
    resolution: { source: simSource('Calderra electoral commission'), rules: 'YES if the Unity Party wins more than half of all seats.', edgeCases: 'Election postponed: voided.' },
  },
  {
    key: 'calderra-turnout',
    question: 'Will turnout in the Calderra election exceed 65%?',
    description: 'Fictional election.',
    category: 'Politics',
    days: 7,
    tags: ['Elections'],
    model: { type: 'walk', mean: 0.47, vol: 0.3 },
    resolution: { source: simSource('Calderra electoral commission'), rules: 'YES if official turnout is above 65.0%.', edgeCases: 'Election postponed: voided.' },
  },
  {
    key: 'acme-earnings',
    question: 'Will Halcyon Robotics beat its quarterly revenue guidance?',
    description: 'Halcyon Robotics is a fictional listed company.',
    category: 'Stocks',
    days: 3,
    tags: ['Earnings'],
    model: { type: 'walk', mean: 0.64, vol: 0.4 },
    resolution: { source: simSource('company earnings release'), rules: 'YES if reported revenue is above the top of guidance.', edgeCases: 'Release delayed beyond close: voided.' },
  },
  {
    key: 'index-up',
    question: 'Will the PULSE-100 index close the week higher?',
    description: 'Fictional equity index.',
    category: 'Stocks',
    days: 4,
    tags: ['Index'],
    model: { type: 'walk', mean: 0.55, vol: 0.45 },
    resolution: { source: simSource('index provider'), rules: 'YES if Friday close is above Monday open.', edgeCases: 'Exchange closure: voided.' },
  },
  {
    key: 'rain-port',
    question: 'Will Port Avalon record more than 10mm of rain tomorrow?',
    description: 'Fictional city.',
    category: 'Weather',
    days: 1,
    tags: ['Rain'],
    model: { type: 'walk', mean: 0.3, vol: 0.5 },
    resolution: { source: simSource('regional weather station'), rules: 'YES if the 24h total exceeds 10.0mm.', edgeCases: 'Station outage: voided.' },
  },
  {
    key: 'heat-record',
    question: 'Will Solano Bay hit 40°C this week?',
    description: 'Fictional city.',
    category: 'Weather',
    days: 5,
    tags: ['Temperature'],
    model: { type: 'walk', mean: 0.22, vol: 0.5 },
    resolution: { source: simSource('regional weather station'), rules: 'YES if any official reading reaches 40.0°C.', edgeCases: 'Station outage: voided.' },
  },
  {
    key: 'film-award',
    question: 'Will "The Long Tide" win Best Picture at the Aurora Awards?',
    description: 'Fictional film and awards show.',
    category: 'Culture',
    days: 6,
    tags: ['Awards'],
    model: { type: 'walk', mean: 0.37, vol: 0.4 },
    resolution: { source: simSource('awards announcement'), rules: 'YES if announced as the winner.', edgeCases: 'Ceremony cancelled: voided.' },
  },
];

export const LIVE_TEAMS: [string, string][] = [
  ['Northbridge FC', 'Harbor City'],
  ['Kingsgate United', 'Ashford Rovers'],
  ['Eastvale Athletic', 'Redcliff Town'],
  ['Marlow Wanderers', 'Port Avalon FC'],
];

export function formatUsdStrike(usdCents: number): string {
  const dollars = usdCents / 100;
  const digits = dollars >= 1000 ? 0 : 2;
  return `$${dollars.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

export type { Market };
