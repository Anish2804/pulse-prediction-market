import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { getRuntime, qk } from '@/client/runtime';
import { describeError } from '@/client/queries';
import { toast } from '@/ui/toast';
import { Button } from '@/ui/primitives';
import { IconExternal } from '@/ui/icons';
import { explorerTx, useWallet } from './wallet';

export function useReceipts() {
  return useQuery({ queryKey: qk.receipts, queryFn: () => getRuntime().client.rpc('listReceipts'), staleTime: 10_000 });
}

/**
 * "Record on Devnet": the wallet signs a memo transaction committing to this trade's hash;
 * the exchange then verifies it on-chain. A demonstration receipt, not settlement.
 */
export function ReceiptButton({ tradeId }: { tradeId: string }) {
  const { data: receipts } = useReceipts();
  const { wallet, account, session } = useWallet();
  const qc = useQueryClient();
  const existing = receipts?.find((r) => r.tradeId === tradeId);

  const record = useMutation({
    mutationFn: async () => {
      if (!wallet || !account || !session) throw new Error('Connect and sign in with your wallet first.');
      const client = getRuntime().client;
      const { memo } = await client.rpc('receiptPayload', { tradeId });
      const { sendReceiptMemo } = await import('./solana'); // code-split: kit loads on demand
      const signature = await sendReceiptMemo(wallet, account, memo);
      toast({ kind: 'info', title: 'Transaction sent', body: 'Waiting for Devnet confirmation and verification…' });
      return client.rpc('registerReceipt', { token: session.token, tradeId, signature });
    },
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.receipts });
      if (r.status === 'VERIFIED') toast({ kind: 'success', title: 'Receipt verified on Devnet', body: `Slot ${r.slot}. This records the trade; it does not settle it.` });
      else if (r.status === 'PENDING') toast({ kind: 'info', title: 'Receipt pending', body: r.error ?? 'Not confirmed yet.' });
      else toast({ kind: 'error', title: 'Receipt rejected', body: r.error ?? 'Verification failed.' });
    },
    onError: (e) => toast({ kind: 'error', title: 'Receipt not recorded', body: e instanceof Error && !('code' in e) ? e.message : describeError(e) }),
  });

  if (existing && existing.status !== 'FAILED') {
    return (
      <a href={explorerTx(existing.signature)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-accent-fg hover:underline">
        {existing.status === 'VERIFIED' ? 'Receipt ✓' : 'Receipt pending'} <IconExternal className="size-3" />
      </a>
    );
  }
  if (!session) {
    return (
      <Link to="/wallet" className="text-xs font-semibold text-muted hover:text-accent-fg">
        Record on Devnet
      </Link>
    );
  }
  return (
    <Button size="sm" variant="ghost" loading={record.isPending} onClick={() => record.mutate()}>
      Record on Devnet
    </Button>
  );
}
