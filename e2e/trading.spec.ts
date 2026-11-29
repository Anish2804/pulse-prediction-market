import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { disableConfirm, openFirstEventMarket, openFresh } from './helpers';

test.describe('market discovery', () => {
  test('lists markets, filters by category and search, and keeps filters in the URL', async ({ page }) => {
    await openFresh(page);
    const cards = page.locator('main article');
    await expect(cards.first()).toBeVisible();
    expect(await cards.count()).toBeGreaterThan(8);

    await page.getByRole('navigation', { name: 'Categories' }).getByRole('button', { name: 'Cricket' }).click();
    await expect(page).toHaveURL(/cat=Cricket/);
    for (const badge of await page.locator('main section[aria-labelledby="markets-title"] article').allInnerTexts()) expect(badge.toLowerCase()).toContain('cricket'); // badges are CSS-uppercased

    await page.getByRole('searchbox', { name: 'Search markets' }).fill('zzz-no-such-market');
    await expect(page.getByText('No markets match')).toBeVisible();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page).not.toHaveURL(/cat=/);
  });

  test('keyboard: "/" focuses search', async ({ page }) => {
    await openFresh(page);
    await page.locator('body').press('/');
    await expect(page.getByRole('searchbox', { name: 'Search markets' })).toBeFocused();
  });
});

test.describe('trading journey', () => {
  test('market detail shows a live order book, trades and chart', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    await expect(page.getByRole('table', { name: /order book/i }).getByRole('button', { name: /^Bid/ }).first()).toBeVisible();
    await expect(page.getByTestId('price-chart').locator('canvas').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recent trades' })).toBeVisible();
    await page.getByRole('tab', { name: 'Resolution' }).click();
    await expect(page.getByText('Resolution source')).toBeVisible();
  });

  test('market buy with confirmation fills and appears in the portfolio', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    const ticket = page.getByRole('region', { name: /^Trade / });
    await ticket.getByRole('textbox', { name: 'Amount' }).fill('10');
    await ticket.getByRole('button', { name: /^Buy Yes · \$10\.00/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Confirm order' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirm buy' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Order filled' })).toBeVisible();

    await page.getByRole('tab', { name: 'Your positions' }).click();
    await expect(page.getByText(/Yes · \d+ shares/)).toBeVisible();

    await page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Portfolio' }).click();
    const active = page.getByRole('table', { name: 'Active positions' });
    await expect(active.getByRole('row')).toHaveCount(2); // header + 1 position
    await expect(page.getByText('Available USDC').locator('..')).not.toContainText('$1,000.00');
  });

  test('limit order rests, shows under Open, and can be cancelled', async ({ page }) => {
    await openFresh(page);
    await disableConfirm(page);
    await page.reload();
    await openFirstEventMarket(page);
    const ticket = page.getByRole('region', { name: /^Trade / });
    await ticket.getByRole('radio', { name: 'Limit' }).click();
    await ticket.getByRole('textbox', { name: /Price/ }).fill('2');
    await ticket.getByRole('textbox', { name: 'Shares' }).fill('250'); // $5.00 at 2¢: far below the market, rests
    await ticket.getByRole('button', { name: /^Buy Yes/ }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Limit order placed' })).toBeVisible();

    await page.goto('/portfolio?tab=open&feed=sim');
    const open = page.getByRole('table', { name: 'Open orders' });
    await expect(open.getByText('2¢')).toBeVisible();
    await open.getByRole('button', { name: /Cancel order/ }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Order cancelled' })).toBeVisible();
    await expect(page.getByText('No open orders')).toBeVisible();
  });

  test('validation: below the $4 minimum disables the order with a reason', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    const ticket = page.getByRole('region', { name: /^Trade / });
    await ticket.getByRole('textbox', { name: 'Amount' }).fill('2');
    await expect(ticket.getByText('Minimum order is $4.')).toBeVisible();
    await expect(ticket.getByRole('button', { name: /^Buy Yes/ })).toBeDisabled();
  });

  test('quick trade from a market card', async ({ page }) => {
    await openFresh(page);
    await disableConfirm(page);
    await page.reload();
    await page.locator('main section[aria-labelledby="markets-title"] article').first().getByRole('button', { name: /^Buy No/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Quick trade' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: /^Buy No/ })).toBeEnabled({ timeout: 15_000 });
    await dialog.getByRole('button', { name: /^Buy No/ }).click();
    await expect(page.getByRole('status').filter({ hasText: /Order filled|Partially filled/ })).toBeVisible();
    await expect(dialog).toBeHidden();
  });
});

test.describe('keyboard-only trading', () => {
  test('place and confirm an order without a mouse', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    await page.locator('body').press('a'); // shortcut: focus the amount field
    const amount = page.getByRole('textbox', { name: 'Amount' });
    await expect(amount).toBeFocused();
    await amount.press('Control+a');
    await page.keyboard.type('10');
    await page.keyboard.press('Enter'); // submits the ticket form
    const dialog = page.getByRole('dialog', { name: 'Confirm order' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Confirm buy' })).toBeFocused(); // focus moved into the dialog
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: 'Order filled' })).toBeVisible();
    await expect(dialog).toBeHidden();
    // Escape-to-close and focus trap are native <dialog> behaviour; verify Escape closes it.
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});

test.describe('real-time resilience', () => {
  test('offline pauses trading; reconnect resyncs from a snapshot', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    await page.getByRole('button', { name: 'Open system panel' }).click();
    const panel = page.getByRole('dialog', { name: 'System' });
    await panel.getByRole('button', { name: 'Go offline' }).click();
    await panel.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByText(/Connection lost/)).toBeVisible();
    await expect(page.getByText('Reconnecting to the exchange. Trading is paused.')).toBeVisible();

    await page.getByRole('button', { name: 'Open system panel' }).click();
    await panel.getByRole('button', { name: 'Reconnect' }).click();
    await expect(panel.getByText(/Snapshot resyncs/).locator('xpath=following-sibling::dd[1]')).not.toHaveText('0');
    await panel.getByRole('button', { name: 'Close dialog' }).click();
    await expect(page.getByText(/Connection lost/)).toBeHidden();
  });

  test('deep link straight to a market (fresh session) shows it with a live price', async ({ page }) => {
    // Regression: (1) a reload right after first boot must not create a different world;
    // (2) the market header must receive ticker updates even when Home was never mounted.
    await openFresh(page);
    const href = await page.locator('main section[aria-labelledby="markets-title"] article h3 a').first().getAttribute('href');
    await page.goto(`${href}?feed=sim`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('main header').getByLabel(/percent chance/)).toBeVisible({ timeout: 15_000 });
  });

  test('state survives a reload (IndexedDB persistence)', async ({ page }) => {
    await openFresh(page);
    await disableConfirm(page);
    await page.reload();
    await openFirstEventMarket(page);
    await page.getByRole('region', { name: /^Trade / }).getByRole('button', { name: /^Buy Yes/ }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Order filled' })).toBeVisible();
    // Regression: user actions persist immediately (not on the 2s timer), so an instant reload keeps them.
    await page.waitForTimeout(200);
    await page.goto('/portfolio?feed=sim');
    await expect(page.getByRole('table', { name: 'Active positions' }).getByRole('row')).toHaveCount(2);
  });
});

test.describe('console hygiene', () => {
  test('no page errors or CSP violations on any route', async ({ page }) => {
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text())) problems.push(`csp: ${m.text()}`);
    });
    await openFresh(page);
    for (const path of ['/', '/live', '/updown', '/portfolio', '/activity', '/leaderboard', '/wallet', '/settings', '/about', '/no-such-page']) {
      await page.goto(`${path}?feed=sim`);
      await expect(page.locator('main')).toBeVisible();
    }
    await page.goto('/?feed=sim');
    await openFirstEventMarket(page);
    await page.waitForTimeout(500);
    expect(problems).toEqual([]);
  });
});

test.describe('accessibility (axe, WCAG 2.1 AA)', () => {
  for (const path of ['/', '/portfolio', '/updown', '/wallet', '/about', '/settings', '/leaderboard', '/live']) {
    test(`no serious violations on ${path}`, async ({ page }) => {
      await openFresh(page, path);
      await page.waitForTimeout(800);
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious.map((v) => `${v.id}: ${v.nodes.length} × ${v.nodes[0]?.target.join(' ')}`)).toEqual([]);
    });
  }

  test('no serious violations on a market page', async ({ page }) => {
    await openFresh(page);
    await openFirstEventMarket(page);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).exclude('.tv-lightweight-charts').analyze();
    const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.nodes.length} × ${v.nodes[0]?.target.join(' ')}`)).toEqual([]);
  });
});
