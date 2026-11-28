import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { create } from 'zustand';
import { getRuntime } from '@/client/runtime';
import { useConnection } from '@/client/live';
import { useMarkets } from '@/client/queries';
import type { Intensity } from '@/sim/simulator';
import { Button, Dialog, Segmented } from '@/ui/primitives';
import { useSettings } from '@/ui/hooks';
import { useVitals } from '@/ui/vitals';
import { toast } from '@/ui/toast';

export const useSystemPanel = create<{ open: boolean; set(v: boolean): void }>((set) => ({ open: false, set: (open) => set({ open }) }));

/**
 * System panel: for reviewers who want to see the engineering, not just the UI.
 *  - Network: inject latency, drop deltas (forces seq-gap resync), or go offline (forces snapshot recovery).
 *  - Simulation intensity: up to "stress" (~10× order flow) to watch rendering hold up.
 *  - Live metrics: FPS, messages per frame, worker tick time, Web Vitals for this session.
 */
export function SystemPanel() {
  const { open, set } = useSystemPanel();
  return (
    <Dialog open={open} onClose={() => set(false)} title="System" description="Network simulation, load, performance and demo controls." wide>
      {open && <PanelBody />}
    </Dialog>
  );
}

function PanelBody() {
  const conn = useConnection();
  const client = getRuntime().client;
  const [net, setNet] = useState(client.network);
  const update = (patch: Partial<typeof net>) => {
    client.setNetwork(patch);
    setNet({ ...client.network });
  };
  const stats = useQuery({ queryKey: ['server-stats'], queryFn: () => client.rpc('stats'), refetchInterval: 2000 });
  // Local choice wins until the server confirms it; otherwise show what the server reports.
  const [chosen, setIntensity] = useState<Intensity>();
  const intensity: Intensity = chosen ?? stats.data?.intensity ?? 'normal';
  const fps = useFps();
  const vitals = useVitals((s) => s.metrics);
  const settings = useSettings();

  return (
    <div className="grid gap-5 text-sm md:grid-cols-2">
      <section aria-labelledby="sys-net">
        <h3 id="sys-net" className="mb-2 font-semibold">
          Network simulation
        </h3>
        <dl className="mb-3 grid grid-cols-2 gap-1 text-xs">
          <dt className="text-muted">Connection</dt>
          <dd className={clsx('font-semibold', conn.state === 'online' ? 'text-yes' : 'text-warn')}>{conn.state}</dd>
          <dt className="text-muted">Snapshot resyncs</dt>
          <dd className="tabular">{conn.resyncs}</dd>
          <dt className="text-muted">Dropped deltas</dt>
          <dd className="tabular">{conn.droppedMessages}</dd>
          <dt className="text-muted">Clock offset</dt>
          <dd className="tabular">{conn.clockOffsetMs} ms</dd>
        </dl>
        <label className="block text-xs text-muted" htmlFor="sys-latency">
          Round-trip latency: <span className="tabular text-text">{net.latencyMs} ms</span>
        </label>
        <input id="sys-latency" type="range" min={0} max={1500} step={50} value={net.latencyMs} onChange={(e) => update({ latencyMs: Number(e.target.value) })} className="w-full accent-[var(--color-accent)]" />
        <p className="mt-2 text-xs text-muted">Drop deltas (forces gap detection → snapshot)</p>
        <Segmented
          size="sm"
          label="Drop rate"
          value={String(net.dropRate)}
          onChange={(v) => update({ dropRate: Number(v) })}
          options={[
            { value: '0', label: '0%' },
            { value: '0.05', label: '5%' },
            { value: '0.2', label: '20%' },
          ]}
        />
        <div className="mt-3">
          <Button size="sm" variant={net.offline ? 'primary' : 'danger'} onClick={() => update({ offline: !net.offline })}>
            {net.offline ? 'Reconnect' : 'Go offline'}
          </Button>
        </div>
      </section>

      <section aria-labelledby="sys-load">
        <h3 id="sys-load" className="mb-2 font-semibold">
          Load & performance
        </h3>
        <Segmented
          size="sm"
          label="Simulation intensity"
          value={intensity}
          onChange={(v) => {
            setIntensity(v);
            void client.rpc('setIntensity', { intensity: v });
          }}
          options={[
            { value: 'calm', label: 'Calm' },
            { value: 'normal', label: 'Normal' },
            { value: 'busy', label: 'Busy' },
            { value: 'stress', label: 'Stress' },
          ]}
        />
        <dl className="mt-3 grid grid-cols-2 gap-1 text-xs">
          <dt className="text-muted">UI frame rate</dt>
          <dd className={clsx('tabular font-semibold', fps >= 55 ? 'text-yes' : fps >= 30 ? 'text-warn' : 'text-no')}>{fps} fps</dd>
          <dt className="text-muted">Messages / frame (max)</dt>
          <dd className="tabular">
            {client.frameStats.frames ? (client.frameStats.messages / client.frameStats.frames).toFixed(1) : '0'} ({client.frameStats.maxPerFrame})
          </dd>
          <dt className="text-muted">Worker tick (avg)</dt>
          <dd className="tabular">{stats.data ? `${stats.data.tickMsAvg.toFixed(2)} ms` : '…'}</dd>
          <dt className="text-muted">Engine events / s</dt>
          <dd className="tabular">{stats.data ? stats.data.eventsPerSec.toFixed(0) : '…'}</dd>
          <dt className="text-muted">Messages sent / s</dt>
          <dd className="tabular">{stats.data ? stats.data.messagesPerSec.toFixed(1) : '…'}</dd>
          <dt className="text-muted">Trades / min</dt>
          <dd className="tabular">{stats.data?.tradesPerMin ?? '…'}</dd>
          <dt className="text-muted">Resting orders</dt>
          <dd className="tabular">{stats.data?.openOrders ?? '…'}</dd>
          <dt className="text-muted">Last persist</dt>
          <dd className="tabular">{stats.data ? `${stats.data.lastPersistMs.toFixed(1)} ms` : '…'}</dd>
        </dl>
        <h4 className="mb-1 mt-3 text-xs font-semibold text-muted">Web Vitals (this session)</h4>
        <dl className="grid grid-cols-5 gap-1 text-center text-xs">
          {(['LCP', 'INP', 'CLS', 'FCP', 'TTFB'] as const).map((k) => {
            const m = vitals[k];
            return (
              <div key={k} className="rounded-md bg-surface-2 p-1.5">
                <dt className="text-[10px] text-muted">{k}</dt>
                <dd className={clsx('tabular font-semibold', m?.rating === 'good' ? 'text-yes' : m?.rating === 'poor' ? 'text-no' : m ? 'text-warn' : 'text-faint')}>
                  {m ? (k === 'CLS' ? m.value.toFixed(3) : `${Math.round(m.value)}`) : '—'}
                </dd>
              </div>
            );
          })}
        </dl>
        <p className="mt-1 text-[10px] text-faint">ms except CLS. INP appears after you interact.</p>
      </section>

      <section aria-labelledby="sys-settings">
        <h3 id="sys-settings" className="mb-2 font-semibold">
          Trading settings
        </h3>
        <label className="flex items-center justify-between gap-3">
          <span>Confirm before placing orders</span>
          <input type="checkbox" checked={settings.confirmOrders} onChange={(e) => settings.set('confirmOrders', e.target.checked)} className="size-4 accent-[var(--color-accent)]" />
        </label>
        <label className="mt-3 block" htmlFor="sys-slip">
          Market order slippage limit: <span className="tabular font-semibold">{settings.slippageCents}¢</span>
        </label>
        <input id="sys-slip" type="range" min={1} max={10} value={settings.slippageCents} onChange={(e) => settings.set('slippageCents', Number(e.target.value))} className="w-full accent-[var(--color-accent)]" />
      </section>

      <DemoControls />
    </div>
  );
}

function DemoControls() {
  const { data } = useMarkets();
  const open = (data ?? []).filter((m) => m.market.status === 'OPEN' && m.market.kind === 'EVENT');
  const [id, setId] = useState('');
  const client = getRuntime().client;
  const resolve = async (outcome: 'YES' | 'NO' | 'VOID') => {
    if (!id) return;
    try {
      await client.rpc('forceResolve', { marketId: id, outcome });
      toast({ kind: 'info', title: outcome === 'VOID' ? 'Market voided' : `Resolved ${outcome}`, body: 'Positions settled. A fresh market replaces it.' });
      setId('');
    } catch (e) {
      toast({ kind: 'error', title: 'Failed', body: e instanceof Error ? e.message : '' });
    }
  };
  return (
    <section aria-labelledby="sys-demo">
      <h3 id="sys-demo" className="mb-2 font-semibold">
        Demo controls
      </h3>
      <label htmlFor="sys-market" className="text-xs text-muted">
        Settle a market now (to see payouts and refunds)
      </label>
      <select id="sys-market" value={id} onChange={(e) => setId(e.target.value)} className="mt-1 h-9 w-full rounded-lg border border-line bg-surface-2 px-2 text-sm">
        <option value="">Choose a market…</option>
        {open.map((m) => (
          <option key={m.market.id} value={m.market.id}>
            {m.market.question}
          </option>
        ))}
      </select>
      <div className="mt-2 grid grid-cols-3 gap-2">
        <Button size="sm" variant="yes" disabled={!id} onClick={() => void resolve('YES')}>
          Yes wins
        </Button>
        <Button size="sm" variant="no" disabled={!id} onClick={() => void resolve('NO')}>
          No wins
        </Button>
        <Button size="sm" disabled={!id} onClick={() => void resolve('VOID')}>
          Void
        </Button>
      </div>
      <Button
        size="sm"
        variant="danger"
        className="mt-4 w-full"
        onClick={async () => {
          if (!confirm('Reset the demo? This deletes your simulated balance, orders and history in this browser.')) return;
          await getRuntime().transport.reset?.();
          location.reload();
        }}
      >
        Reset demo data
      </Button>
    </section>
  );
}

function useFps() {
  const [fps, setFps] = useState(60);
  const frames = useRef(0);
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const loop = (t: number) => {
      frames.current++;
      if (t - last >= 1000) {
        setFps(Math.round((frames.current * 1000) / (t - last)));
        frames.current = 0;
        last = t;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return fps;
}
