/**
 * Solana wallet integration via the Wallet Standard.
 *
 * Instead of bundling an adapter per wallet, we discover every installed wallet that implements
 * the standard (Phantom, Solflare, Backpack, …) with getWallets(). No private keys ever touch
 * PULSE: the wallet signs, we only see public keys and signatures.
 */

import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { create } from 'zustand';
import { getRuntime } from '@/client/runtime';
import type { Session } from '@/server/protocol';

export const DEVNET_CHAIN = 'solana:devnet';
export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const explorerAddress = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

// Feature shapes from the Solana wallet-standard spec (typed locally to avoid an extra package).
interface ConnectFeature {
  'standard:connect': { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> };
}
interface DisconnectFeature {
  'standard:disconnect': { disconnect(): Promise<void> };
}
interface SignMessageFeature {
  'solana:signMessage': { signMessage(...inputs: { account: WalletAccount; message: Uint8Array }[]): Promise<{ signedMessage: Uint8Array; signature: Uint8Array }[]> };
}
export interface SignAndSendFeature {
  'solana:signAndSendTransaction': {
    signAndSendTransaction(...inputs: { account: WalletAccount; chain: string; transaction: Uint8Array }[]): Promise<{ signature: Uint8Array }[]>;
  };
}
export interface SignTxFeature {
  'solana:signTransaction': { signTransaction(...inputs: { account: WalletAccount; chain?: string; transaction: Uint8Array }[]): Promise<{ signedTransaction: Uint8Array }[]> };
}

export const has = <F extends string>(w: Wallet, f: F) => f in w.features;

export const supportsDevnet = (w: Wallet) => w.chains.includes(DEVNET_CHAIN);

export function isSolanaWallet(w: Wallet): boolean {
  return w.chains.some((c) => c.startsWith('solana:')) && has(w, 'standard:connect') && has(w, 'solana:signMessage');
}

// ── Store ────────────────────────────────────────────────────────────────────────────────

type Status = 'idle' | 'connecting' | 'connected' | 'signing' | 'error';

interface WalletState {
  wallets: Wallet[];
  wallet: Wallet | null;
  account: WalletAccount | null;
  session: Session | null;
  status: Status;
  error: string | null;
  refreshWallets(): void;
  connect(w: Wallet): Promise<void>;
  signIn(): Promise<void>;
  disconnect(): Promise<void>;
  restoreSession(): Promise<void>;
}

const SESSION_KEY = 'pulse-session';
const readSession = (): Session | null => {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
};
const writeSession = (s: Session | null) => {
  try {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* storage unavailable: session lasts for this page only */
  }
};

export const useWallet = create<WalletState>((set, get) => ({
  wallets: [],
  wallet: null,
  account: null,
  session: null,
  status: 'idle',
  error: null,

  refreshWallets() {
    const { get: list } = getWallets();
    set({ wallets: list().filter(isSolanaWallet) });
  },

  async connect(w) {
    set({ status: 'connecting', error: null });
    try {
      const { accounts } = await (w.features as unknown as ConnectFeature)['standard:connect'].connect();
      const account = accounts.find((a) => a.chains.some((c) => c.startsWith('solana:'))) ?? accounts[0];
      if (!account) throw new Error('The wallet did not share an account.');
      set({ wallet: w, account, status: 'connected', error: supportsDevnet(w) ? null : 'This wallet does not report Solana Devnet support. Sign-in works, but Devnet receipts need a Devnet-capable wallet (Phantom: enable Testnet mode).' });
    } catch (e) {
      set({ status: 'error', error: friendly(e, 'Connection was cancelled.') });
    }
  },

  async signIn() {
    const { account, wallet } = get();
    if (!account || !wallet) return;
    set({ status: 'signing', error: null });
    try {
      const client = getRuntime().client;
      const challenge = await client.rpc('authNonce', { address: account.address, origin: location.origin });
      // Defence in depth: never ask the wallet to sign a sign-in message for another site or key.
      if (!challenge.message.startsWith(`${location.host} wants you to sign in`) || !challenge.message.includes(`
${account.address}
`)) {
        throw new Error('The sign-in request did not match this site or wallet, so it was not signed.');
      }
      const [out] = await (wallet.features as unknown as SignMessageFeature)['solana:signMessage'].signMessage({ account, message: new TextEncoder().encode(challenge.message) });
      if (!out) throw new Error('No signature returned.');
      const session = await client.rpc('authVerify', { address: account.address, message: challenge.message, signature: Array.from(out.signature) });
      writeSession(session);
      getRuntime().transport.setAuthToken?.(session.token); // re-bind after any reconnect
      void getRuntime().queryClient.invalidateQueries();
      set({ session, status: 'connected' });
    } catch (e) {
      set({ status: 'connected', error: friendly(e, 'Signing was cancelled.') });
    }
  },

  async disconnect() {
    const { wallet, session } = get();
    if (session) void getRuntime().client.rpc('authLogout', { token: session.token }).catch(() => undefined);
    writeSession(null);
    getRuntime().transport.setAuthToken?.(null);
    try {
      if (wallet && has(wallet, 'standard:disconnect')) await (wallet.features as unknown as DisconnectFeature)['standard:disconnect'].disconnect();
    } catch {
      /* ignore */
    }
    set({ wallet: null, account: null, session: null, status: 'idle', error: null });
  },

  async restoreSession() {
    const s = readSession();
    if (!s) return;
    try {
      const valid = await getRuntime().client.rpc('authSession', { token: s.token });
      if (valid) {
        set({ session: valid });
        getRuntime().transport.setAuthToken?.(s.token); // server mode: bind this connection
      } else writeSession(null);
    } catch {
      /* exchange not ready; leave signed out */
    }
  },
}));

export function watchWallets() {
  const api = getWallets();
  useWallet.getState().refreshWallets();
  const off1 = api.on('register', () => useWallet.getState().refreshWallets());
  const off2 = api.on('unregister', () => useWallet.getState().refreshWallets());
  return () => {
    off1();
    off2();
  };
}

function friendly(e: unknown, fallback: string): string {
  const msg = e instanceof Error ? e.message : '';
  if (/reject|cancel|denied|declined/i.test(msg)) return fallback;
  return msg || fallback;
}
