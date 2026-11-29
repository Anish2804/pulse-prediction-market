// @vitest-environment node
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import WebSocket from 'ws';
import { ed25519 } from '@noble/curves/ed25519.js';
import { getBase58Decoder } from '@solana/kit';
import type { Asset, SpotPrice } from '@/sim/simulator';
import type { ServerMessage, SignInChallenge } from '@/server/protocol';
import { loadConfig } from './config';
import { createApp } from './app';

/**
 * Server order latency over a real WebSocket: client send → validation → matching →
 * durable group commit → acknowledgement. Run with `npm run bench`.
 * Uses PGlite (PostgreSQL in WebAssembly, single connection) unless DATABASE_URL_BENCH is set,
 * so absolute numbers are NOT representative of a production PostgreSQL server.
 */
const T0 = Math.floor(Date.now() / 300_000) * 300_000 + 60_000;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
const r1 = (n: number) => Math.round(n * 100) / 100;

async function client(url: string) {
  const ws = new WebSocket(url, { headers: { origin: 'http://localhost:5173' } });
  const waiters = new Map<number, (m: ServerMessage) => void>();
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as ServerMessage;
    if (m.t === 'res') waiters.get(m.id)?.(m);
  });
  await new Promise((r) => ws.once('open', r));
  let id = 1;
  const call = (method: string, params: unknown) =>
    new Promise<ServerMessage>((resolve) => {
      const rid = id++;
      waiters.set(rid, resolve);
      ws.send(JSON.stringify({ t: 'rpc', id: rid, method, params }));
    });
  const secret = ed25519.utils.randomSecretKey();
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  const ch = (await call('authNonce', { address, origin: 'http://localhost:5173' })) as Extract<ServerMessage, { t: 'res'; ok: true }>;
  const message = (ch.result as SignInChallenge).message;
  await call('authVerify', { address, message, signature: Array.from(ed25519.sign(new TextEncoder().encode(message), secret)) });
  return { ws, call };
}

test('server order latency and throughput', async () => {
  const prices: Partial<Record<Asset, SpotPrice>> = { BTC: { usdCents: 6_000_000, ts: T0, source: 'simulated' }, ETH: { usdCents: 250_000, ts: T0, source: 'simulated' }, SOL: { usdCents: 15_000, ts: T0, source: 'simulated' } };
  const url = process.env.DATABASE_URL_BENCH ?? 'pglite:memory';
  const config = { ...loadConfig({ DATABASE_URL: url, PORT: '0', HOST: '127.0.0.1', PULSE_FEED: 'sim', PULSE_ALLOWED_ORIGINS: 'http://localhost:5173', PULSE_ORDER_BURST: '100000', PULSE_ORDER_PER_SECOND: '100000', PULSE_RPC_BURST: '100000', PULSE_RPC_PER_SECOND: '100000', PULSE_SIGNUP_GRANT_USDC: '100000' }), verifyReceipts: false };
  const app = await createApp(config, { log: () => {}, feed: { mode: 'simulated', prices, get: (a) => prices[a] }, now: () => T0, manualClock: true, migrationsDir: join(process.cwd(), 'server', 'migrations') });
  const port = await app.start();
  const market = Object.values(app.core.ex.state.markets).find((m) => m.kind === 'EVENT')!;
  // ~$4.50 resting bids far from the market (2–31¢), inside the $4–$50 order limits.
  const order = (who: number, i: number) => {
    const price = 2 + (i % 30);
    return { clientOrderId: `bench-${who}-${i}-xxxx`, marketId: market.id, outcome: i % 2 ? 'YES' : 'NO', side: 'BUY', type: 'LIMIT', price, shares: Math.ceil(450 / price) };
  };

  // 1) Sequential: one client, one order at a time.
  const c1 = await client(`ws://127.0.0.1:${port}/ws`);
  const seq: number[] = [];
  for (let i = 0; i < 300; i++) {
    const t = performance.now();
    const res = await c1.call('placeOrder', order(1, i));
    seq.push(performance.now() - t);
    if (!(res.t === 'res' && res.ok)) throw new Error(`order ${i} rejected: ${JSON.stringify(res)}`);
  }
  // 2) Concurrent: 8 clients, 100 orders each, all in flight at once.
  const clients = await Promise.all(Array.from({ length: 8 }, () => client(`ws://127.0.0.1:${port}/ws`)));
  const conc: number[] = [];
  const t0 = performance.now();
  await Promise.all(
    clients.map(async (c, k) =>
      Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const t = performance.now();
          await c.call('placeOrder', order(10 + k, i));
          conc.push(performance.now() - t);
        }),
      ),
    ),
  );
  const elapsed = performance.now() - t0;
  const commit = app.core.metrics.commitBatch.stats();
  const result = {
    measuredAt: new Date().toISOString(),
    database: url.startsWith('pglite') ? 'PGlite (PostgreSQL in WebAssembly, single connection): not representative of production PostgreSQL' : 'PostgreSQL',
    node: process.version,
    cpu: cpus()[0]?.model,
    commitIntervalMs: config.commitIntervalMs,
    sequential: { orders: seq.length, p50Ms: r1(pct(seq, 0.5)), p95Ms: r1(pct(seq, 0.95)), p99Ms: r1(pct(seq, 0.99)) },
    concurrent: { clients: 8, orders: conc.length, ordersPerSec: Math.round((conc.length / elapsed) * 1000), p50Ms: r1(pct(conc, 0.5)), p95Ms: r1(pct(conc, 0.95)), p99Ms: r1(pct(conc, 0.99)) },
    groupCommit: { commits: commit.count, meanCommandsPerCommit: r1(commit.mean) },
    invariantsOk: app.core.invariants().ok,
    invariantProblems: app.core.invariants().problems.slice(0, 5),
  };
  for (const c of [c1, ...clients]) c.ws.close();
  await app.stop();
  mkdirSync('docs/measurements', { recursive: true });
  writeFileSync('docs/measurements/server-latency.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  expect(result.invariantsOk).toBe(true);
}, 300_000);
