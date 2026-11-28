import { expect, test } from '@playwright/test';
import { openFresh } from './helpers';

test('mobile: bottom navigation, no horizontal scroll, trade ticket on market page', async ({ page }) => {
  await openFresh(page);
  const bottom = page.getByRole('navigation', { name: 'Main' }).last();
  await expect(bottom).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.locator('main section[aria-labelledby="markets-title"] article').first().getByRole('heading').getByRole('link').click();
  await expect(page.getByRole('region', { name: /^Trade / })).toBeVisible();
  await bottom.getByRole('link', { name: 'Portfolio' }).click();
  await expect(page.getByRole('heading', { name: 'Portfolio' })).toBeVisible();
});
