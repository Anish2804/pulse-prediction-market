// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import pg from 'pg';
import { ed25519 } from '@noble/curves/ed25519.js';
import { getBase58Decoder } from '@solana/kit';
import type { Asset, SpotPrice } from '@/sim/simulator';
import type { Session } from '@/server/core';
import type { PlaceOrderResult } from '@/engine/types';
import type { ServerMessage, SignInChallenge, Session as AuthSession } from '@/server/protocol';
import { loadConfig } from './config';
import { createApp, type App } from './app';

/**
 * Integration tests against real PostgreSQL (PGlite: Postgres compiled to WebAssembly).
 * CI runs the same suite against a PostgreSQL 17 service container via DATABASE_URL_TEST.
 */

const T0 = Math.floor(Date.now() / 300_000) * 300_000 + 60_000;
const dirs: string[] = [];
const apps: App[] = [];

/**
 * A fresh, empty database per test. Locally: a PGlite data directory. In CI: a new database on
 * the PostgreSQL service (DATABASE_URL_TEST points at an admin database such as `postgres`).
 */
async function dbUrl(): Promise<string> {
  const admin = process.env.DATABASE_URL_TEST;
  if (admin) {
    const name = `pulse_t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(`create database ${name}`);
    await c.end();
    const u = new URL(admin);
    u.pathname = `/${name}`;
    return u.toString();
  }
  const d = mkdtempSync(join(tmpdir(), 'pulse-pg-'));
  dirs.push(d);
  return `pglite:${d}`;
}

function feed() {
  const prices: Partial<Record<Asset, SpotPrice>> = {
    BTC: { usdCents: 6_000_000, ts: T0, source: 'simulated' },
    ETH: { usdCents: 250_000, ts: T0, source: 'simulated' },
    SOL: { usdCents: 15_000, ts: T0, source: 'simulated' },
  };
  return { mode: 'simulated' as const, prices, get: (a: Asset) => prices[a] };
}

async function boot(url: string, opts: { onFatal?: (e: unknown) => void; port?: number; orderBurst?: number } = {}) {
  const config = { ...loadConfig({ DATABASE_URL: url, PORT: String(opts.port ?? 0), HOST: '127.0.0.1', PULSE_FEED: 'sim', PULSE_ALLOWED_ORIGINS: 'http://localhost:5173', PULSE_COMMIT_INTERVAL_MS: '5', PULSE_ORDER_BURST: String(opts.orderBurst ?? 12) }), verifyReceipts: false };
  const app = await createApp(config, { log: () => {}, feed: feed(), now: () => T0, manualClock: true, migrationsDir: join(process.cwd(), 'server', 'migrations'), onFatal: opts.onFatal ?? (() => {}) });
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sessionClient(app: App) {
  const inbox: ServerMessage[] = [];
  const session = app.core.connect((m) => inbox.push(m));
  let id = 1;
  const call = async <T,>(method: string, params?: unknown): Promise<T> => {
    const rid = id++;
    session.handle({ t: 'rpc', id: rid, method, params });
    for (let i = 0; i < 400; i++) {
      const r = inbox.find((m) => m.t === 'res' && m.id === rid);
      if (r && r.t === 'res') {
        if (r.ok) return r.result as T;
        throw Object.assign(new Error(r.error.message), { code: r.error.code });
      }
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error(`no response to ${method}`);
  };
  return { session: session as Session, inbox, call };
}

async function signIn(c: { call: <T>(m: string, p?: unknown) => Promise<T> }) {
  const secret = ed25519.utils.randomSecretKey();
  const address = getBase58Decoder().decode(ed25519.getPublicKey(secret));
  const ch = await c.call<SignInChallenge>('authNonce', { address, origin: 'http://localhost:5173' });
  const s = await c.call<AuthSession>('authVerify', { address, message: ch.message, signature: Array.from(ed25519.sign(new TextEncoder().encode(ch.message), secret)) });
  return { address, token: s.token };
}

function humanMarket(app: App, id = 'humans-only') {
  const base = Object.values(app.core.ex.state.markets).find((m) => m.kind === 'EVENT')!;
  app.core.ex.addMarket({ ...structuredClone(base), id, slug: id, createdAt: T0, closesAt: T0 + 86_400_000 }, []);
  return id;
}

const stable = (app: App) => {
  const s = app.core.ex.state;
  return JSON.stringify({ accounts: s.accounts, orders: s.orders, positions: s.positions, collateral: s.collateralMicro, deposited: s.depositedMicro, commandSeq: s.commandSeq });
};

async function sqlReconcile(app: App) {
  // Balances derived purely from the journal in SQL must equal the projected accounts table.
  const derived = (
    await app.db.query<{ account: string; bal: number }>(
      `select account, sum(delta)::bigint as bal from (
         select credit_account as account, amount_micro as delta from ledger_entries
         union all select debit_account, -amount_micro from ledger_entries) x
       group by account`,
    )
  ).rows;
  const byKey = new Map(derived.map((r) => [r.account, Number(r.bal)]));
  const accounts = (await app.db.query<{ id: string; cash_micro: number; locked_micro: number }>('select id, cash_micro, locked_micro from accounts')).rows;
  for (const a of accounts) {
    expect(byKey.get(`cash:${a.id}`) ?? 0).toBe(Number(a.cash_micro));
    expect(byKey.get(`locked:${a.id}`) ?? 0).toBe(Number(a.locked_micro));
    const mem = app.core.ex.state.accounts[a.id]!;
    expect(Number(a.cash_micro)).toBe(mem.cashMicro);
  }
  expect(byKey.get('clearing') ?? 0).toBe(0);
}

describe('server persistence (PostgreSQL)', () => {
  it('applies migrations, writes commands and projections, and reconciles the ledger in SQL', async () => {
    const app = await boot(await dbUrl());
    const c = sessionClient(app);
    await signIn(c);
    const mkt = humanMarket(app);
    await c.call<PlaceOrderResult>('placeOrder', { clientOrderId: 'persist-1', marketId: mkt, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 30, shares: 20 });
    for (let i = 0; i < 8; i++) {
      app.core.tick(250);
      app.core.flush();
    }
    await app.store.flush();
    const counts = (await app.db.query<Record<string, number>>(
      `select (select count(*) from commands)::int as commands, (select count(*) from ledger_entries)::int as ledger,
              (select count(*) from orders)::int as orders, (select count(*) from users)::int as users,
              (select count(*) from sessions)::int as sessions, (select count(*) from checkpoints)::int as checkpoints`,
    )).rows[0]!;
    expect(counts.commands).toBe(app.core.ex.state.commandSeq);
    expect(counts.ledger).toBeGreaterThan(0);
    expect(counts.orders).toBeGreaterThan(0);
    expect(counts.users).toBe(1);
    expect(counts.sessions).toBe(1);
    expect(counts.checkpoints).toBeGreaterThanOrEqual(1);
    const token = (await app.db.query<{ token_hash: string }>('select token_hash from sessions')).rows[0]!.token_hash;
    expect(token).toMatch(/^[0-9a-f]{64}$/); // only the hash is stored
    await sqlReconcile(app);
  });

  it('recovers the exact state after a graceful restart', async () => {
    const url = await dbUrl();
    const app1 = await boot(url);
    const c = sessionClient(app1);
    await signIn(c);
    const mkt = humanMarket(app1);
    await c.call('placeOrder', { clientOrderId: 'restart-1', marketId: mkt, outcome: 'NO', side: 'BUY', type: 'LIMIT', price: 35, shares: 30 });
    for (let i = 0; i < 6; i++) app1.core.tick(250);
    const before = stable(app1);
    await app1.stop();
    apps.splice(apps.indexOf(app1), 1);
    const app2 = await boot(url);
    expect(stable(app2)).toBe(before);
    expect(app2.core.invariants().problems).toEqual([]);
  });

  it('recovers from a crash (no final checkpoint) by replaying the command log', async () => {
    const url = await dbUrl();
    const app1 = await boot(url);
    const c = sessionClient(app1);
    const { token } = await signIn(c);
    const mkt = humanMarket(app1);
    await c.call('placeOrder', { clientOrderId: 'crash-order-1', marketId: mkt, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 22, shares: 25 });
    for (let i = 0; i < 6; i++) app1.core.tick(250);
    await app1.store.flush(); // durable, but NO checkpoint after these commands
    const before = stable(app1);
    const seq = app1.core.ex.state.commandSeq;
    await app1.db.close(); // simulate the process dying: memory is gone, no graceful shutdown
    apps.splice(apps.indexOf(app1), 1);
    const app2 = await boot(url);
    expect(app2.core.replayed).toBeGreaterThan(0);
    expect(app2.core.ex.state.commandSeq).toBe(seq);
    expect(stable(app2)).toBe(before);
    // The signed-in session survived the crash too.
    const c2 = sessionClient(app2);
    c2.session.handle({ t: 'auth', token });
    await new Promise((r) => setTimeout(r, 20));
    expect(c2.session.accountId).not.toBeNull();
  });

  it('handles concurrent submissions from two users without double spending or duplicate orders', async () => {
    const app = await boot(await dbUrl(), { orderBurst: 1000 }); // isolate concurrency from rate limiting
    const alice = sessionClient(app);
    const bob = sessionClient(app);
    await signIn(alice);
    await signIn(bob);
    const mkt = humanMarket(app);
    const submit = (c: typeof alice, who: string, i: number) =>
      c
        .call('placeOrder', { clientOrderId: `${who}-conc-${i}`, marketId: mkt, outcome: i % 2 ? 'YES' : 'NO', side: 'BUY', type: 'LIMIT', price: 40 + (i % 20), shares: 10 })
        .catch((e: { code: string }) => e.code);
    const results = await Promise.all([...Array.from({ length: 50 }, (_, i) => submit(alice, 'a', i)), ...Array.from({ length: 50 }, (_, i) => submit(bob, 'b', i))]);
    // Every outcome is either accepted or a clean business rejection (e.g. balance exhausted).
    expect(results.filter((r) => typeof r === 'string' && !['INSUFFICIENT_BALANCE'].includes(r))).toEqual([]);
    // Duplicate submissions racing each other create exactly one order.
    const dup = await Promise.all([1, 2, 3].map(() => alice.call<PlaceOrderResult>('placeOrder', { clientOrderId: 'same-key-race', marketId: mkt, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 5, shares: 100 })));
    expect(new Set(dup.map((d) => d.order.id)).size).toBe(1);
    await app.store.flush();
    expect(app.core.invariants().problems).toEqual([]);
    await sqlReconcile(app);
    const rows = (await app.db.query<{ n: number }>("select count(*)::int as n from orders where client_order_id = 'same-key-race'")).rows[0]!;
    expect(rows.n).toBe(1);
  });

  it('fails requests and goes crash-only when a commit fails', async () => {
    let fatal: unknown;
    const app = await boot(await dbUrl(), { onFatal: (e) => (fatal = e) });
    const c = sessionClient(app);
    await signIn(c);
    const mkt = humanMarket(app);
    const realTx = app.db.tx.bind(app.db);
    (app.db as { tx: typeof app.db.tx }).tx = async () => {
      throw new Error('disk full');
    };
    await expect(c.call('placeOrder', { clientOrderId: 'doomed-1', marketId: mkt, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 30, shares: 20 })).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(fatal).toBeInstanceOf(Error);
    expect(app.store.isFailed).toBe(true);
    (app.db as { tx: typeof app.db.tx }).tx = realTx;
  });
});

describe('server HTTP and WebSocket API', () => {
  async function listening() {
    const app = await boot(await dbUrl());
    const port = await app.start();
    return { app, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws` };
  }

  it('serves health, metrics, paginated markets and strict HTTP semantics', async () => {
    const { base } = await listening();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const ready = await fetch(`${base}/readyz`);
    expect(await ready.json()).toMatchObject({ status: 'ready' });
    const p1 = await fetch(`${base}/api/v1/markets?limit=3`);
    expect(p1.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(p1.headers.get('x-content-type-options')).toBe('nosniff');
    const j1 = (await p1.json()) as { data: { market: { id: string } }[]; nextCursor: string };
    expect(j1.data).toHaveLength(3);
    const j2 = (await (await fetch(`${base}/api/v1/markets?limit=3&cursor=${j1.nextCursor}`)).json()) as { data: { market: { id: string } }[] };
    expect(j2.data[0]!.market.id).not.toBe(j1.data[0]!.market.id);
    expect((await fetch(`${base}/api/v1/markets?cursor=garbage`)).status).toBe(400);
    expect((await fetch(`${base}/api/v1/me`)).status).toBe(401);
    expect((await fetch(`${base}/api/v1/markets`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    const metrics = await (await fetch(`${base}/metrics`)).text();
    expect(metrics).toContain('pulse_db_commit_duration_ms_bucket');
    const cors = await fetch(`${base}/api/v1/markets`, { headers: { origin: 'http://localhost:5173' } });
    expect(cors.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    const evil = await fetch(`${base}/api/v1/markets`, { headers: { origin: 'https://evil.example' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('rejects WebSocket connections from other origins', async () => {
    const { ws } = await listening();
    const status = await new Promise<number>((resolve) => {
      const s = new WebSocket(ws, { headers: { origin: 'https://evil.example' } });
      s.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      s.on('open', () => resolve(101));
    });
    expect(status).toBe(403);
  });

  it('trades over a real WebSocket: sign in, order, account delta, REST order history and ledger', async () => {
    const { app, base, ws } = await listening();
    const mkt = humanMarket(app);
    const sock = new WebSocket(ws, { headers: { origin: 'http://localhost:5173' } });
    const inbox: ServerMessage[] = [];
    sock.on('message', (d) => inbox.push(JSON.parse(String(d)) as ServerMessage));
    await new Promise((r) => sock.once('open', r));
    let id = 1;
    const call = async <T,>(method: string, params?: unknown): Promise<T> => {
      const rid = id++;
      sock.send(JSON.stringify({ t: 'rpc', id: rid, method, params }));
      for (let i = 0; i < 400; i++) {
        const r = inbox.find((m) => m.t === 'res' && m.id === rid);
        if (r && r.t === 'res') {
          if (r.ok) return r.result as T;
          throw Object.assign(new Error(r.error.message), { code: r.error.code });
        }
        await new Promise((res) => setTimeout(res, 5));
      }
      throw new Error('timeout');
    };
    sock.send(JSON.stringify({ t: 'sub', channel: 'account' }));
    sock.send('not json');
    const { token } = await signIn({ call });
    const r = await call<PlaceOrderResult>('placeOrder', { clientOrderId: 'ws-order-1', marketId: mkt, outcome: 'YES', side: 'BUY', type: 'LIMIT', price: 25, shares: 40 });
    expect(r.order.status).toBe('OPEN');
    app.core.flush();
    await new Promise((res) => setTimeout(res, 30));
    expect(inbox.some((m) => m.t === 'delta' && 'channel' in m && m.channel === 'account')).toBe(true);
    sock.send(JSON.stringify({ t: 'ping', ts: 42 }));
    await new Promise((res) => setTimeout(res, 30));
    expect(inbox.find((m) => m.t === 'pong')).toMatchObject({ ts: 42 });

    const auth = { authorization: `Bearer ${token}` };
    const orders = (await (await fetch(`${base}/api/v1/me/orders?status=open`, { headers: auth })).json()) as { data: { client_order_id: string; status: string }[] };
    expect(orders.data.map((o) => o.client_order_id)).toContain('ws-order-1');
    const ledger = (await (await fetch(`${base}/api/v1/me/ledger`, { headers: auth })).json()) as { data: { reason: string }[] };
    expect(ledger.data.map((e) => e.reason)).toEqual(expect.arrayContaining(['reserve', 'deposit']));
    expect(app.core.metrics.invalidMessages.get()).toBeGreaterThanOrEqual(1);
    sock.close();
  });
});
