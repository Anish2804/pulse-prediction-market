import { expect, type Page } from '@playwright/test';

/** Fresh exchange per test: clear IndexedDB/localStorage, force the simulated price feed. */
export async function openFresh(page: Page, path = '/') {
  await page.goto(`/?feed=sim`);
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('pulse');
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  });
  await page.goto(`${path}${path.includes('?') ? '&' : '?'}feed=sim`);
  await expect(page.getByRole('link', { name: 'PULSE home' })).toBeVisible();
}

/** Turn off the confirmation step for faster flows (it has its own test). */
export async function disableConfirm(page: Page) {
  await page.evaluate(() => {
    localStorage.setItem('pulse-settings', JSON.stringify({ state: { confirmOrders: false, slippageCents: 3, bookPerspective: 'YES' }, version: 0 }));
  });
}

export async function openFirstEventMarket(page: Page) {
  const card = page.locator('article').filter({ hasNot: page.getByText('Live', { exact: true }) }).filter({ has: page.getByRole('button', { name: /^Buy Yes/ }) }).first();
  await card.getByRole('heading').getByRole('link').click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  // Wait for real liquidity from the bots.
  await expect(page.getByRole('table', { name: /order book/i }).getByRole('button', { name: /^Ask/ }).first()).toBeVisible({ timeout: 20_000 });
}
