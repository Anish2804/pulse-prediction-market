import { EngineError } from '@/engine/errors';
import type { Trade } from '@/engine/types';
import type { Receipt } from './protocol';

/**
 * On-chain trade receipts (Solana Devnet).
 *
 * A receipt is a Devnet transaction, signed by the user's wallet, containing one SPL Memo
 * instruction whose text commits to a SHA-256 hash of the simulated trade:
 *     PULSE receipt v1 | trade <id> | sha256 <hex>
 * This proves "this wallet attested to this trade record at this time". It is NOT settlement:
 * PULSE trades are simulated and no value moves on-chain.
 *
 * Verification (server side) checks: transaction exists and is confirmed, did not fail,
 * was signed by the session's wallet, invokes the Memo program, and the memo text is exactly
 * the expected string. Duplicate registration (same trade or same signature) is rejected.
 */

export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const DEVNET_RPC = 'https://api.devnet.solana.com';
const SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

export async function tradeHash(t: Trade): Promise<string> {
  // Canonical, ordered field list so the hash is reproducible by anyone with the trade record.
  const canonical = [t.id, t.marketId, t.yesPrice, t.shares, t.kind, t.takerOutcome, t.takerSide, t.ts].join('|');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const receiptMemo = (tradeId: string, hash: string) => `PULSE receipt v1 | trade ${tradeId} | sha256 ${hash}`;

export function assertSignatureFormat(sig: string) {
  if (!SIGNATURE_RE.test(sig)) throw new EngineError('RECEIPT_INVALID', 'Malformed transaction signature.');
}

interface ParsedInstruction {
  programId?: string;
  program?: string;
  parsed?: unknown;
}
interface GetTransactionResult {
  slot: number;
  blockTime: number | null;
  meta: { err: unknown } | null;
  transaction: {
    message: {
      accountKeys: { pubkey: string; signer: boolean }[];
      instructions: ParsedInstruction[];
    };
  };
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Look the transaction up on Devnet and check it matches the expected receipt. */
export async function verifyReceiptOnChain(r: Receipt, fetchImpl: FetchLike, rpcUrl = DEVNET_RPC): Promise<Receipt> {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [r.signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }],
    }),
  });
  if (!res.ok) return { ...r, status: 'PENDING', error: 'Devnet RPC unavailable, will retry.' };
  const body = (await res.json()) as { result?: GetTransactionResult | null; error?: { message: string } };
  if (body.error) return { ...r, status: 'PENDING', error: body.error.message };
  const tx = body.result;
  if (!tx) return { ...r, status: 'PENDING', error: 'Not confirmed yet.' };
  if (tx.meta?.err) return { ...r, status: 'FAILED', error: 'Transaction failed on-chain.' };
  const signer = tx.transaction.message.accountKeys.find((k) => k.signer && k.pubkey === r.address);
  if (!signer) return { ...r, status: 'FAILED', error: 'Transaction was not signed by your wallet.' };
  const memoIx = tx.transaction.message.instructions.find((ix) => ix.programId === MEMO_PROGRAM_ID);
  if (!memoIx) return { ...r, status: 'FAILED', error: 'Transaction has no memo instruction.' };
  if (memoIx.parsed !== r.memo) return { ...r, status: 'FAILED', error: 'Memo does not match this trade.' };
  return { ...r, status: 'VERIFIED', slot: tx.slot, ...(tx.blockTime ? { blockTime: tx.blockTime } : {}), verifiedAt: Date.now() };
}
