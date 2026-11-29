/**
 * Everything that needs @solana/kit lives here, so the (large) kit bundle is only downloaded on
 * the Wallet page or the moment a receipt is recorded; never on the market list.
 */
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  devnet as devnetCluster,
  getBase58Decoder,
  getTransactionEncoder,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { DEVNET_RPC, MEMO_PROGRAM_ID } from '@/server/receipts';
import { DEVNET_CHAIN, has, type SignAndSendFeature, type SignTxFeature } from './wallet';

// ── Devnet RPC ───────────────────────────────────────────────────────────────────────────

let rpc: ReturnType<typeof createSolanaRpc<ReturnType<typeof devnetCluster>>> | undefined;
// Typing the URL as Devnet unlocks Devnet-only methods such as requestAirdrop.
const devnet = () => (rpc ??= createSolanaRpc(devnetCluster(DEVNET_RPC)));

export async function getDevnetBalance(addr: string): Promise<bigint> {
  const { value } = await devnet().getBalance(address(addr), { commitment: 'confirmed' }).send();
  return value;
}

export async function requestAirdrop(addr: string): Promise<string> {
  return devnet().requestAirdrop(address(addr), lamports(1_000_000_000n), { commitment: 'confirmed' }).send();
}

/**
 * Build, sign and send a Devnet transaction containing one SPL Memo instruction with the
 * receipt text. Returns the base58 transaction signature.
 */
export async function sendReceiptMemo(wallet: Wallet, account: WalletAccount, memo: string): Promise<string> {
  // Network validation: only ever build a Devnet transaction for a wallet that supports Devnet.
  if (!wallet.chains.includes(DEVNET_CHAIN)) throw new Error('Switch your wallet to Solana Devnet to record receipts.');
  const payer = address(account.address);
  const { value: blockhash } = await devnet().getLatestBlockhash({ commitment: 'confirmed' }).send();
  const memoInstruction = {
    programAddress: address(MEMO_PROGRAM_ID),
    accounts: [{ address: payer, role: AccountRole.READONLY_SIGNER }],
    data: new TextEncoder().encode(memo),
  };
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstruction(memoInstruction, m),
  );
  const tx = compileTransaction(message);
  const bytes = new Uint8Array(getTransactionEncoder().encode(tx));

  if (has(wallet, 'solana:signAndSendTransaction')) {
    const [out] = await (wallet.features as unknown as SignAndSendFeature)['solana:signAndSendTransaction'].signAndSendTransaction({ account, chain: DEVNET_CHAIN, transaction: bytes });
    if (!out) throw new Error('Wallet returned no signature.');
    return getBase58Decoder().decode(out.signature);
  }
  if (has(wallet, 'solana:signTransaction')) {
    const [out] = await (wallet.features as unknown as SignTxFeature)['solana:signTransaction'].signTransaction({ account, chain: DEVNET_CHAIN, transaction: bytes });
    if (!out) throw new Error('Wallet returned no signed transaction.');
    // The wallet returns fully signed wire bytes; submit them ourselves as base64.
    const b64 = btoa(String.fromCharCode(...out.signedTransaction));
    return devnet().sendTransaction(b64 as Parameters<ReturnType<typeof devnet>['sendTransaction']>[0], { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
  }
  throw new Error('This wallet cannot sign transactions.');
}
