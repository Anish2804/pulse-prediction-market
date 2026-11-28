import { test, type Page } from '@playwright/test';
import { writeFileSync, mkdirSync } from 'node:fs';
import { openFresh, openFirstEventMarket } from './helpers';

/**
 * Rendering performance under load. Excluded from the normal run; execute with:
 *   npx playwright test --grep @perf --project=desktop
 *
 * Scenario: a market page (book + tape + chart + ticket all live), simulation at "stress"
 * intensity, CPU throttled 4× via the Chrome DevTools Protocol to approximate a mid-range phone.
 * We sample for 10 s and record frame intervals and long tasks (>50 ms main-thread blocks),
 * once with frame batching (default) and once with ?batch=off.
 */

type Result = { mode: string; frames: number; avgFps: number; p95FrameMs: number; droppedFramePct: number; longTasks: number; longTaskMs: number };

async function measure(page: Page, mode: 'batched' | 'unbatched'): Promise<Result> {
  await openFresh(page, mode === 'unbatched' ? '/?batch=off' : '/');
  await openFirstEventMarket(page);
  await page.evaluate(async () => {
    // Stress intensity via the System panel's RPC.
    const btn = document.querySelector<HTMLButtonElement>('button[aria-label="Open system panel"]');
    btn?.click();
  });
  await page.getByRole('radio', { name: 'Stress' }).click();
  await page.getByRole('button', { name: 'Close dialog' }).click();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.waitForTimeout(1500); // settle
  const r = await page.evaluate(async () => {
    const intervals: number[] = [];
    let longTasks = 0;
    let longTaskMs = 0;
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        longTasks++;
        longTaskMs += e.duration;
      }
    });
    obs.observe({ type: 'longtask', buffered: false });
    await new Promise<void>((resolve) => {
      let last = performance.now();
      const end = last + 10_000;
      const loop = (t: number) => {
        intervals.push(t - last);
        last = t;
        if (t < end) requestAnimationFrame(loop);
        else resolve();
      };
      requestAnimationFrame(loop);
    });
    obs.disconnect();
    const sorted = [...intervals].sort((a, b) => a - b);
    const total = intervals.reduce((s, x) => s + x, 0);
    return {
      frames: intervals.length,
      avgFps: (intervals.length / total) * 1000,
      p95FrameMs: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      droppedFramePct: (intervals.filter((x) => x > 1000 / 30).length / intervals.length) * 100,
      longTasks,
      longTaskMs,
    };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  return { mode, ...r };
}

test('@perf frame batching under stress load (4× CPU throttle)', async ({ page }) => {
  test.setTimeout(120_000);
  const results: Result[] = [];
  results.push(await measure(page, 'unbatched'));
  results.push(await measure(page, 'batched'));
  for (const r of results) {
    for (const k of ['avgFps', 'p95FrameMs', 'droppedFramePct', 'longTaskMs'] as const) r[k] = Math.round(r[k] * 10) / 10;
  }
  console.log(JSON.stringify(results, null, 2));
  mkdirSync('docs/measurements', { recursive: true });
  writeFileSync('docs/measurements/frame-batching.json', JSON.stringify({ measuredAt: new Date().toISOString(), cpuThrottle: 4, durationSec: 10, results }, null, 2));
});
