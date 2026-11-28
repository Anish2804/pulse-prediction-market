import { useEffect, useRef, useState } from 'react';
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { Market } from '@/engine/types';
import type { CandleRange } from '@/server/protocol';
import { useHistory } from '@/client/queries';
import { getRegistry } from '@/client/live';
import { ErrorState, Segmented, Skeleton } from '@/ui/primitives';

const RANGES: CandleRange[] = ['1H', '6H', '1D', '1W', 'ALL'];

/**
 * Probability chart (TradingView Lightweight Charts, loaded lazily with the market route).
 *
 * Live updates bypass React entirely: we subscribe to the ticker store and call series.update()
 * at most once per animation frame, so a busy market never re-renders the component tree.
 */
export default function PriceChart({ market }: { market: Market }) {
  const [range, setRange] = useState<CandleRange>(market.kind === 'EVENT' ? '1D' : '1H');
  const [mode, setMode] = useState<'line' | 'candles'>('line');
  const history = useHistory(market.id, range);
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Area'> | ISeriesApi<'Candlestick'> | null>(null);
  const lastTime = useRef(0);

  // Create the chart once.
  useEffect(() => {
    if (!el.current) return;
    const css = getComputedStyle(document.documentElement);
    const muted = css.getPropertyValue('--color-faint').trim() || '#6b7487';
    const line = css.getPropertyValue('--color-line').trim() || '#252c3b';
    const chart = createChart(el.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: muted, fontFamily: 'Inter Variable, system-ui, sans-serif', attributionLogo: true },
      grid: { vertLines: { color: 'transparent' }, horzLines: { color: line } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      crosshair: { mode: CrosshairMode.Magnet },
      handleScale: { axisPressedMouseMove: false },
    });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // (Re)create the series when the mode changes, then load data.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !history.data) return;
    if (seriesRef.current) chart.removeSeries(seriesRef.current);
    const priceFormat = { type: 'custom' as const, formatter: (p: number) => `${p.toFixed(0)}%`, minMove: 1 };
    if (mode === 'line') {
      const s = chart.addSeries(AreaSeries, {
        lineColor: '#8b6dff',
        topColor: 'rgba(139,109,255,0.28)',
        bottomColor: 'rgba(139,109,255,0.02)',
        lineWidth: 2,
        priceFormat,
        autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
      });
      const data = dedupe(history.data.points.map((p) => ({ time: Math.floor(p.t / 1000) as UTCTimestamp, value: p.yes })));
      s.setData(data);
      lastTime.current = data.at(-1)?.time ?? 0;
      seriesRef.current = s;
    } else {
      const s = chart.addSeries(CandlestickSeries, {
        upColor: '#2fd08c',
        downColor: '#ff5c7a',
        borderVisible: false,
        wickUpColor: '#2fd08c',
        wickDownColor: '#ff5c7a',
        priceFormat,
      });
      const data = history.data.candles.map((c) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close }));
      s.setData(data);
      lastTime.current = data.at(-1)?.time ?? 0;
      seriesRef.current = s;
    }
    chart.timeScale().fitContent();
  }, [history.data, mode]);

  // Live updates: ticker store → series.update, batched per animation frame.
  useEffect(() => {
    if (mode !== 'line') return;
    const r = getRegistry();
    let frame = 0;
    const unsub = r.ticker.subscribeKey(market.id, () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const t = r.ticker.get(market.id);
        const s = seriesRef.current as ISeriesApi<'Area'> | null;
        if (!t || !s) return;
        const time = Math.max(lastTime.current, Math.floor(Date.now() / 1000)) as UTCTimestamp;
        lastTime.current = time;
        s.update({ time, value: t.price });
      });
    });
    return () => {
      unsub();
      cancelAnimationFrame(frame);
    };
  }, [market.id, mode]);

  return (
    <section aria-labelledby="chart-title" className="card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id="chart-title" className="text-sm font-semibold">
          {market.yesLabel} probability
        </h2>
        <div className="flex gap-2">
          <Segmented size="sm" label="Chart type" value={mode} onChange={setMode} options={[{ value: 'line', label: 'Line' }, { value: 'candles', label: 'Candles' }]} />
          <Segmented size="sm" label="Chart range" value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r, label: r }))} />
        </div>
      </div>
      <p id={`chart-desc-${market.id}`} className="sr-only">
        Chart of {market.yesLabel} probability over {range}. The current price, order book and recent trades are available as text below.
      </p>
      <div className="relative h-64 sm:h-72" aria-describedby={`chart-desc-${market.id}`} data-testid="price-chart">
        <div ref={el} className="absolute inset-0" />
        {history.isPending && <Skeleton className="absolute inset-0" />}
        {history.isError && (
          <div className="absolute inset-0 grid place-items-center bg-surface">
            <ErrorState title="Chart unavailable" onRetry={() => void history.refetch()} />
          </div>
        )}
      </div>
      <p className="mt-2 text-[11px] text-faint">Simulated market data. History before this browser first opened PULSE is synthetic.</p>
    </section>
  );
}

function dedupe<T extends { time: UTCTimestamp }>(rows: T[]): T[] {
  const out: T[] = [];
  for (const r of rows) {
    if (out.length && out.at(-1)!.time >= r.time) out[out.length - 1] = { ...r, time: out.at(-1)!.time };
    else out.push(r);
  }
  return out;
}
