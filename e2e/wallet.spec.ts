import { expect, test, type Page } from '@playwright/test';
import { disableConfirm, openFirstEventMarket, openFresh } from './helpers';

/**
 * A test wallet that speaks the real Wallet Standard registration protocol and signs with a
 * WebCrypto Ed25519 key. Devnet RPC calls are intercepted, so the test needs no SOL and no
 * network, but every PULSE code path (discovery, connect, SIWS verify, tx build, receipt
 * verification) runs for real.
 */
async function installTestWallet(page: Page) {
  await page.addInitScript(() => {
    const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const b58 = (bytes: Uint8Array) => {
      let n = 0n;
      for (const b of bytes) n = (n << 8n) + BigInt(b);
      let out = '';
      while (n > 0n) {
        out = ALPHABET[Number(n % 58n)] + out;
        n /= 58n;
      }
      for (const b of bytes) {
        if (b !== 0) break;
        out = '1' + out;
      }
      return out;
    };
    const ready = (async () => {
      const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
      const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
      return { kp, pub, address: b58(pub) };
    })();
    const w = window as unknown as Record<string, unknown>;
    void ready.then(async ({ kp, pub, address }) => {
      const account = { address, publicKey: pub, chains: ['solana:devnet'], features: ['solana:signMessage', 'solana:signAndSendTransaction'] };
      w.__testWalletAddress = address;
      const wallet = {
        version: '1.0.0',
        name: 'PULSE Test Wallet',
        icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=',
        chains: ['solana:devnet'],
        get accounts() {
          return [account];
        },
        features: {
          'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [account] }) },
          'standard:disconnect': { version: '1.0.0', disconnect: async () => {} },
          'standard:events': { version: '1.0.0', on: () => () => {} },
          'solana:signMessage': {
            version: '1.0.0',
            signMessage: async ({ message }: { message: Uint8Array<ArrayBuffer> }) => [{ signedMessage: message, signature: new Uint8Array(await crypto.subtle.sign('Ed25519', kp.privateKey, message)) }],
          },
          'solana:signAndSendTransaction': {
            version: '1.0.0',
            supportedTransactionVersions: [0],
            signAndSendTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
              // Remember the memo the app put in the transaction, so the mocked RPC can echo it.
              const text = new TextDecoder().decode(transaction);
              const i = text.indexOf('PULSE receipt v1');
              // The memo is the last instruction; a v0 message then ends with an (empty) address-lookup
              // table list, i.e. a trailing 0x00 byte. Strip trailing non-printable bytes.
              w.__lastMemo = i >= 0 ? text.slice(i).replace(/[^ -~]+$/, '') : '';
              const sig = new Uint8Array(64);
              crypto.getRandomValues(sig);
              return [{ signature: sig }];
            },
          },
        },
      };
      const register = ({ register }: { register: (x: unknown) => void }) => register(wallet);
      window.addEventListener('wallet-standard:app-ready', (e) => register((e as CustomEvent).detail));
      window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: register }));
    });
  });

  // Devnet RPC mock (main thread and worker).
  await page.route('https://api.devnet.solana.com/**', async (route) => {
    const body = route.request().postDataJSON() as { method: string; id: number };
    const ok = (result: unknown) => route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result } });
    if (body.method === 'getBalance') return ok({ context: { slot: 1 }, value: 2_500_000_000 });
    if (body.method === 'getLatestBlockhash') return ok({ context: { slot: 1 }, value: { blockhash: '4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAn', lastValidBlockHeight: 100 } });
    if (body.method === 'getTransaction') {
      const [memo, address] = await page.evaluate(() => [(window as unknown as Record<string, string>).__lastMemo, (window as unknown as Record<string, string>).__testWalletAddress]);
      return ok({
        slot: 4242,
        blockTime: Math.floor(Date.now() / 1000),
        meta: { err: null },
        transaction: { message: { accountKeys: [{ pubkey: address, signer: true }], instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', parsed: memo }] } },
      });
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not mocked' } } });
  });
}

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
