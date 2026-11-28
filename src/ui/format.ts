import { formatUsd, MICRO_PER_USDC, type Micro } from '@/engine/money';

export { formatUsd };

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export function formatVolume(micro: Micro): string {
  const usd = micro / MICRO_PER_USDC;
  return usd < 1000 ? formatUsd(micro) : `$${compact.format(usd)}`;
}

export function formatPnl(micro: Micro): string {
  if (Math.abs(micro) < 5_000) return formatUsd(0);
  return formatUsd(micro, { sign: true });
}

export function formatShares(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatAvgCents(c: number): string {
  return `${c.toFixed(c % 1 === 0 ? 0 : 1)}¢`;
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return '0s';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec.toString().padStart(2, '0')}s`;
  return `${sec}s`;
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const timeSecFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export const formatTime = (t: number) => timeFmt.format(t);
export const formatTimeSec = (t: number) => timeSecFmt.format(t);
export const formatDateTime = (t: number) => dateTimeFmt.format(t);

export function formatRelative(t: number, now = Date.now()): string {
  const diff = Math.round((now - t) / 1000);
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return formatDateTime(t);
}

export function formatUsdCents(usdCents: number): string {
  return (usdCents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function shortAddress(a: string): string {
  return a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}
