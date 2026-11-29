import { expect, test, type Browser, type Page } from '@playwright/test';
import { installTestWallet } from './helpers';

/**
 * Server mode, end to end: a real PULSE Node server (embedded PostgreSQL) and a client build
 * pointed at it over WebSockets. Two independent browser contexts are two different traders.
 */

async function trader(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await installTestWallet(page);
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('pulse-settings', JSON.stringify({ state: { confirmOrders: false, slippageCents: 3, bookPerspective: 'YES' }, version: 0 })));
  return page;
}

async function signIn(page: Page) {
  await page.goto('/wallet');
  await page.getByRole('button', { name: 'PULSE Test Wallet' }).click();
  await page.getByRole('button', { name: 'Sign message' }).click();
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
}

test('signed-out visitors can browse a shared server but must sign in to trade', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/Shared PULSE server/)).toBeVisible();
  await expect(page.locator('main article').first()).toBeVisible();
  await page.goto('/portfolio');
  await expect(page.getByText('Sign in to see your portfolio')).toBeVisible();
  await page.goto('/');
  await page.locator('main section[aria-labelledby="markets-title"] article').first().getByRole('heading').getByRole('link').click();
  await expect(page.getByRole('link', { name: 'Sign in to trade' })).toBeVisible();
});

test('two traders in separate browsers trade with each other through the server', async ({ browser }) => {
  const alice = await trader(browser);
  const bob = await trader(browser);
  await signIn(alice);
  await signIn(bob);

  // Alice opens a market and rests NO @ 99¢: a YES ask at 1¢, the best possible price, so Bob's buy must hit her first.
  // Politics markets are plain Yes/No event markets (live and Up/Down markets use other labels).
  await bob.goto('/?cat=Politics');
  await bob.locator('main section[aria-labelledby="markets-title"] article').first().getByRole('heading').getByRole('link').click();
  const marketUrl = bob.url();
  // Alice opens the same market now, so she can act the moment Bob's bid appears.
  await alice.goto(marketUrl);
  const book = bob.getByRole('table', { name: /order book/i });
  await expect(book.getByRole('button', { name: /^Bid \d+ cents/ }).first()).toBeVisible({ timeout: 15_000 });

  // Bob rests a YES bid one cent above the best bid. Market makers always quote spreads of at
  // least 2¢, so this sits strictly inside the spread and becomes the only best bid.
  const label = (await book.getByRole('button', { name: /^Bid \d+ cents/ }).first().getAttribute('aria-label'))!;
  const price = Number(/^Bid (\d+) cents/.exec(label)![1]) + 1;
  // Both legs must meet the $4 minimum: Bob pays `price`, Alice pays `100 - price` per share.
  const shares = Math.ceil(450 / Math.min(price, 100 - price));
  const bTicket = bob.getByRole('region', { name: /^Trade / });
  await bTicket.getByRole('radio', { name: 'Limit' }).click();
  await bTicket.getByRole('textbox', { name: /Price/ }).fill(String(price));
  await bTicket.getByRole('textbox', { name: 'Shares' }).fill(String(shares));
  await bTicket.getByRole('button', { name: /^Buy Yes/ }).click();
  await expect(bob.getByRole('status').filter({ hasText: 'Limit order placed' })).toBeVisible();

  // Alice, in her own browser, sells into Bob's bid by buying NO at exactly the complement.
  // A limit at that price can only cross bids >= Bob's, and Bob's is the only one there.
  const aTicket = alice.getByRole('region', { name: /^Trade / });
  await expect(alice.getByRole('table', { name: /order book/i }).getByRole('button', { name: new RegExp(`^Bid ${price} cents`) })).toBeVisible({ timeout: 15_000 });
  await aTicket.getByRole('radio', { name: 'Limit' }).click();
  await aTicket.getByRole('radiogroup', { name: 'Outcome' }).getByRole('radio').nth(1).click();
  await aTicket.getByRole('textbox', { name: /Price/ }).fill(String(100 - price));
  await aTicket.getByRole('textbox', { name: 'Shares' }).fill(String(shares));
  await aTicket.getByRole('button', { name: /^Buy No/ }).click();
  await expect(alice.getByRole('status').filter({ hasText: 'Order filled' })).toBeVisible();

  // Bob is notified that his resting order filled, and his portfolio shows the YES position.
  await expect(bob.getByRole('status').filter({ hasText: 'Limit order filled' })).toBeVisible({ timeout: 10_000 });
  await bob.goto('/portfolio?tab=active');
  await expect(bob.getByRole('table', { name: 'Active positions' }).getByText('Yes', { exact: true })).toBeVisible();
  await alice.goto('/portfolio?tab=active');
  await expect(alice.getByRole('table', { name: 'Active positions' }).getByText('No', { exact: true })).toBeVisible();

  // Both humans appear on the shared leaderboard.
  await bob.goto('/leaderboard');
  // The server is shared (a retry adds more traders), so check these two are present, not a total.
  await expect(bob.getByRole('row').filter({ hasText: 'You' })).toHaveCount(1);
  expect(await bob.getByRole('row').filter({ hasText: '…' }).count()).toBeGreaterThanOrEqual(2);
});

test('reconnects with backoff after the socket is killed, then resyncs', async ({ page }) => {
  // Proxy the real WebSocket so the test can sever it (a genuine connection drop, not a simulation).
  let kill: (() => Promise<void>) | undefined;
  let connections = 0;
  await page.routeWebSocket('ws://localhost:8788/ws', (ws) => {
    connections++;
    ws.connectToServer();
    kill = () => ws.close({ code: 1012, reason: 'test kill' });
  });
  await page.goto('/');
  await expect(page.locator('main article').first()).toBeVisible();
  expect(connections).toBe(1);
  await kill!();
  await expect(page.getByText(/Connection to the PULSE server lost/)).toBeVisible();
  // The transport reconnects by itself; the banner clears once fresh snapshots arrive.
  await expect(page.getByText(/Connection to the PULSE server lost/)).toBeHidden({ timeout: 35_000 });
  await expect(page.getByText(/Resyncing/)).toBeHidden({ timeout: 10_000 });
  expect(connections).toBe(2);
  await expect(page.locator('main article').first()).toBeVisible();
});
