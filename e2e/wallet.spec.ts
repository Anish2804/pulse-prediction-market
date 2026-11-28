import { expect, test } from '@playwright/test';
import { disableConfirm, installTestWallet, openFirstEventMarket, openFresh } from './helpers';

test('connect a Wallet Standard wallet, see Devnet balance, sign in with Solana', async ({ page }) => {
  await installTestWallet(page);
  await openFresh(page, '/wallet');
  await page.getByRole('button', { name: 'PULSE Test Wallet' }).click();
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await expect(page.getByText('2.5000 SOL')).toBeVisible();
  await page.getByRole('button', { name: 'Sign message' }).click();
  await expect(page.getByText('Signed in')).toBeVisible();
  await expect(page.getByText(/Session valid until/)).toBeVisible();
});

test('wallet sign-in + receipt within one session (no reload)', async ({ page }) => {
  await installTestWallet(page);
  await openFresh(page);
  await disableConfirm(page);
  await page.reload();

  await page.getByRole('link', { name: /Connect/ }).click();
  await page.getByRole('button', { name: 'PULSE Test Wallet' }).click();
  await page.getByRole('button', { name: 'Sign message' }).click();
  await expect(page.getByText('Signed in')).toBeVisible();

  // Navigate client-side (keeps wallet connection), trade, then record a receipt.
  await page.getByRole('link', { name: 'PULSE home' }).click();
  await openFirstEventMarket(page);
  await page.getByRole('region', { name: /^Trade / }).getByRole('button', { name: /^Buy Yes/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Order filled' })).toBeVisible();
  await page.getByRole('tab', { name: 'Your positions' }).click();
  await page.getByRole('button', { name: 'Record on Devnet' }).first().click();
  await expect(page.getByRole('status').filter({ hasText: 'Receipt verified on Devnet' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('link', { name: /Receipt ✓/ }).first()).toBeVisible();

  await page.getByRole('link', { name: /…/ }).first().click(); // wallet button shows short address
  await expect(page.getByRole('region', { name: 'On-chain receipts' }).getByText('verified', { exact: true })).toBeVisible();
});
