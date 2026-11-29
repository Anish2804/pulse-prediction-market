import { test, type Page } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openFresh, openFirstEventMarket } from './helpers';

/**
 * Browser performance measurements. Opt-in: PERF=1 npx playwright test --grep @perf --project=desktop
 * Every test writes raw results + environment to docs/measurements/. Nothing is estimated.
 *
 * Scenario: market page (book + depth + tape + chart + ticket all live), simulation at "stress"
 * (~12× normal order flow), Chromium via Playwright, CDP CPU throttling where stated.
 */

const RUNS = 3;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
};
const round = (n: number) => Math.round(n * 10) / 10;

async function env(page: Page) {
  return page.evaluate(() => ({ userAgent: navigator.userAgent, hardwareConcurrency: navigator.hardwareConcurrency, viewport: `${innerWidth}x${innerHeight}` }));
}

async function stressMarket(page: Page, path = '/') {
  await openFresh(page, path);
  await openFirstEventMarket(page);
  await page.getByRole('button', { name: 'Open system panel' }).click();
  await page.getByRole('radio', { name: 'Stress' }).click();
  await page.getByRole('button', { name: 'Close dialog' }).click();
}

function save(name: string, data: unknown) {
  mkdirSync('docs/measurements', { recursive: true });
  writeFileSync(`docs/measurements/${name}.json`, JSON.stringify({ measuredAt: new Date().toISOString(), ...(data as object) }, null, 2));
  console.log(name, JSON.stringify(data, null, 2));
}

async function frameStats(page: Page, ms: number) {
  return page.evaluate(async (duration) => {
    const intervals: number[] = [];
    let longTasks = 0;
    let longTaskMs = 0;
    const obs = new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        longTasks++;
        longTaskMs += e.duration;
      }
    });
    obs.observe({ type: 'longtask', buffered: false });
    await new Promise<void>((resolve) => {
      let last = performance.now();
      const end = last + duration;
      const loop = (t: number) => {
        intervals.push(t - last);
        last = t;
        if (t < end) requestAnimationFrame(loop);
        else resolve();
      };
      requestAnimationFrame(loop);
    });
    obs.disconnect();
    const total = intervals.reduce((s, x) => s + x, 0);
    const sorted = [...intervals].sort((a, b) => a - b);
    return {
      avgFps: (intervals.length / total) * 1000,
      p95FrameMs: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      droppedFramePct: (intervals.filter((x) => x > 1000 / 30).length / intervals.length) * 100,
      longTasks,
      longTaskMs,
    };
  }, ms);
}

test('@perf rendering under stress load (4× CPU throttle), batched vs unbatched, 3 runs each', async ({ page }) => {
  test.setTimeout(600_000);
  const results: Record<string, { avgFps: number; p95FrameMs: number; droppedFramePct: number; longTasks: number; longTaskMs: number }[]> = { unbatched: [], batched: [] };
  for (let r = 0; r < RUNS; r++) {
    for (const mode of ['unbatched', 'batched'] as const) {
      await stressMarket(page, mode === 'unbatched' ? '/?batch=off' : '/');
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      await page.waitForTimeout(1500);
      results[mode]!.push(await frameStats(page, 10_000));
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
  }
  const summary = Object.fromEntries(
    Object.entries(results).map(([k, runs]) => [
      k,
      {
        medianAvgFps: round(median(runs.map((x) => x.avgFps))),
        medianP95FrameMs: round(median(runs.map((x) => x.p95FrameMs))),
        medianDroppedFramePct: round(median(runs.map((x) => x.droppedFramePct))),
        medianLongTaskMs: round(median(runs.map((x) => x.longTaskMs))),
        runs,
      },
    ]),
  );
  save('frame-batching', { cpuThrottle: 4, durationSecPerRun: 10, runs: RUNS, environment: await env(page), summary });
});

test('@perf interaction latency (Event Timing, INP proxy) under stress load, 4× throttle', async ({ page }) => {
  test.setTimeout(300_000);
  const all: number[] = [];
  const perRun: { p75: number; p98: number; max: number; reported: number }[] = [];
  for (let r = 0; r < RUNS; r++) {
    await stressMarket(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await page.evaluate(() => {
      const w = window as unknown as { __inter: Map<number, number> };
      w.__inter = new Map();
      new PerformanceObserver((l) => {
        for (const e of l.getEntries() as PerformanceEventTiming[]) {
          if (!e.interactionId) continue;
          w.__inter.set(e.interactionId, Math.max(w.__inter.get(e.interactionId) ?? 0, e.duration));
        }
      }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit);
    });
    const ticket = page.getByRole('region', { name: /^Trade / });
    for (let i = 0; i < 10; i++) {
      await ticket.getByRole('radiogroup', { name: 'Outcome' }).getByRole('radio').nth(i % 2).click();
      await ticket.getByRole('radio', { name: i % 2 ? 'Market' : 'Limit' }).click();
      await page.getByRole('tab', { name: i % 2 ? 'Resolution' : 'Your positions' }).click();
    }
    await page.waitForTimeout(500);
    const durations = await page.evaluate(() => [...(window as unknown as { __inter: Map<number, number> }).__inter.values()]);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    // Interactions under the 16 ms threshold are not reported; count them as 16 ms (an upper bound).
    const padded = [...durations, ...Array.from({ length: Math.max(0, 30 - durations.length) }, () => 16)];
    all.push(...padded);
    perRun.push({ p75: round(pct(padded, 0.75)), p98: round(pct(padded, 0.98)), max: round(Math.max(...padded)), reported: durations.length });
  }
  save('interaction-latency', {
    cpuThrottle: 4,
    interactionsPerRun: 30,
    runs: RUNS,
    note: 'Max Event Timing duration per interaction (clicks on ticket toggles and tabs). Web Vitals INP ≈ the 98th percentile for this many interactions. Durations under 16 ms are not reported by the browser and are counted as 16 ms.',
    environment: await env(page),
    medianP75Ms: median(perRun.map((r) => r.p75)),
    medianP98Ms: median(perRun.map((r) => r.p98)),
    overallP98Ms: round(pct(all, 0.98)),
    perRun,
  });
});

test('@perf memory under sustained stress activity (3 minutes)', async ({ page }) => {
  test.setTimeout(400_000);
  await stressMarket(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const heap = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return (metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0) / 1_048_576;
  };
  await cdp.send('HeapProfiler.enable');
  await cdp.send('HeapProfiler.collectGarbage');
  const samples: { t: number; mb: number }[] = [];
  const t0 = Date.now();
  for (let i = 0; i <= 18; i++) {
    samples.push({ t: Math.round((Date.now() - t0) / 1000), mb: round(await heap()) });
    if (i < 18) await page.waitForTimeout(10_000);
  }
  await cdp.send('HeapProfiler.collectGarbage');
  const afterGc = round(await heap());
  save('memory-sustained', {
    durationSec: 180,
    note: 'Main-thread JS heap of the page (the exchange worker has its own heap). Garbage collection forced at start and end.',
    environment: await env(page),
    startMb: samples[0]!.mb,
    peakMb: Math.max(...samples.map((s) => s.mb)),
    endAfterGcMb: afterGc,
    samples,
  });
});
