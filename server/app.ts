/**
 * PULSE multi-user server: ExchangeCore + PostgreSQL + HTTP (REST, health, metrics) + WebSockets.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ExchangeCore, type Logger } from '@/server/core';
import { requireSession } from '@/server/auth';
import { PriceFeed } from '@/server/feed';
import { FEE_SCHEDULE } from '@/engine/fees';
import { FEE_CATEGORY_FOR } from '@/engine/types';
import { isEngineError } from '@/engine/errors';
import type { FetchLike } from '@/server/receipts';
import type { PriceSource, SpotPrice, Asset } from '@/sim/simulator';
import type { FeedStatus } from '@/server/protocol';
import type { Config } from './config';
import { openDb, type Db } from './db';
import { migrate } from './migrate';
import { PgStore, loadRecovery } from './store';

const MAX_WS_PAYLOAD = 16 * 1024;
const MAX_WS_PER_IP = 20;
const MAX_SUBS_PER_SESSION = 64;
const SLOW_CONSUMER_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;

export interface AppDeps {
  log: Logger;
  /** Tests inject a deterministic feed and clock. */
  feed?: PriceSource & { mode: FeedStatus['mode']; prices: Partial<Record<Asset, SpotPrice>>; start?(): void; stop?(): void };
  now?: () => number;
  fetchImpl?: FetchLike;
  migrationsDir?: string;
  onFatal?: (err: unknown) => void;
  /** Disable the simulation clock (tests drive tick/flush manually). */
  manualClock?: boolean;
}

export interface App {
  core: ExchangeCore;
  db: Db;
  store: PgStore;
  port(): number;
  start(): Promise<number>;
  stop(): Promise<void>;
}

export async function createApp(config: Config, deps: AppDeps): Promise<App> {
  const log = deps.log;
  const db = await openDb(config.databaseUrl);
  const migrationsDir = deps.migrationsDir ?? join(dirname(fileURLToPath(import.meta.url)), 'migrations');
  const ran = await migrate(db, migrationsDir);
  if (ran.length) log('info', 'migrations applied', { ran });

  const rec = await loadRecovery(db);
  log('info', 'recovery loaded', { checkpointSeq: rec.checkpointSeq, replayCommands: rec.replay.length, lastSeq: rec.lastSeq });

  // The feed is created before the core but notifies it; a ref breaks the cycle.
  const ref: { core?: ExchangeCore } = {};
  let stopping = false;
  const fatal = (err: unknown) => {
    if (stopping) return;
    (deps.onFatal ?? (() => process.exit(1)))(err);
  };
  const store = new PgStore(db, log, { commitIntervalMs: config.commitIntervalMs, checkpointEvery: config.checkpointEvery, onFatal: fatal });
  store.setLastCheckpoint(rec.checkpointSeq);

  const feed = deps.feed ?? new PriceFeed({ live: config.feed === 'auto', onChange: () => ref.core?.markFeedDirty() });

  const t0 = performance.now();
  const core = new ExchangeCore({
    mode: 'server',
    feed,
    ...(deps.now ? { now: deps.now } : {}),
    fetchImpl: config.verifyReceipts ? (deps.fetchImpl ?? ((url, init) => fetch(url, init))) : undefined,
    restored: rec.restored,
    replay: rec.replay,
    hooks: store.hooks,
    afterMutation: () => store.waitForCommit(),
    demoControls: config.demoControls,
    signupGrantMicro: config.signupGrantMicro,
    simTakers: config.simTakers,
    orderRate: { burst: config.orderBurst, perSecond: config.orderPerSecond },
    rpcRate: { burst: config.rpcBurst, perSecond: config.rpcPerSecond },
    allowedOrigins: config.allowedOrigins,
    logger: log,
    onSessionCreated: (s) => store.sessionCreated(s),
    onSessionRevoked: (h) => store.sessionRevoked(h),
    onReceipt: (r) => store.receipt(r),
  });
  ref.core = core;
  store.metrics = core.metrics;
  Object.assign(core.auth.sessions, rec.sessions);
  Object.assign(core.receipts, rec.receipts);
  store.getState = () => core.ex.state;
  store.getSnapshot = () => core.snapshot();

  const inv = core.invariants();
  if (!inv.ok) {
    log('error', 'invariants failed after recovery; refusing to start', { problems: inv.problems.slice(0, 10) });
    await db.close();
    throw new Error(`recovery produced an inconsistent state: ${inv.problems[0]}`);
  }
  log('info', 'exchange ready', { replayMs: Math.round(performance.now() - t0), commandSeq: core.ex.state.commandSeq, markets: Object.keys(core.ex.state.markets).length });
  await store.flush(true); // durable checkpoint of the booted state (incl. simulator bookkeeping)

  // ── HTTP ───────────────────────────────────────────────────────────────────────────────
  const securityHeaders: Record<string, string> = {
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-site',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'cache-control': 'no-store',
  };

  const send = (res: ServerResponse, status: number, body: unknown, rid: string, headers: Record<string, string> = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { ...securityHeaders, 'content-type': typeof body === 'string' ? 'text/plain; version=0.0.4' : 'application/json', 'x-request-id': rid, ...headers });
    res.end(text);
  };
  const fail = (res: ServerResponse, status: number, code: string, message: string, rid: string, headers: Record<string, string> = {}) =>
    send(res, status, { error: { code, message, requestId: rid } }, rid, headers);

  const http = createServer((req, res) => {
    const started = performance.now();
    const ridHeader = req.headers['x-request-id'];
    const rid = typeof ridHeader === 'string' && /^[\w-]{1,64}$/.test(ridHeader) ? ridHeader : randomUUID();
    const origin = req.headers.origin;
    const cors: Record<string, string> = {};
    if (origin && config.allowedOrigins.includes(origin)) {
      Object.assign(cors, { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-allow-headers': 'authorization, x-request-id', 'access-control-allow-methods': 'GET, OPTIONS' });
    }
    res.on('finish', () => {
      const url = (req.url ?? '').split('?')[0];
      log('info', 'http', { rid, method: req.method, path: url, status: res.statusCode, ms: Math.round((performance.now() - started) * 10) / 10 });
    });
    void handleHttp(req, res, rid, cors).catch((e: unknown) => {
      if ((e as { status?: number }).status === 400) return fail(res, 400, 'BAD_REQUEST', 'Invalid cursor.', rid, cors);
      log('error', 'http handler failed', { rid, err: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) fail(res, 500, 'INTERNAL', 'Internal error.', rid, cors);
    });
  });

  const bearer = (req: IncomingMessage) => {
    const h = req.headers.authorization;
    return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : undefined;
  };

  async function handleHttp(req: IncomingMessage, res: ServerResponse, rid: string, cors: Record<string, string>) {
    if (req.method === 'OPTIONS') return send(res, 204, '', rid, cors);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Only GET is supported over HTTP; trading uses the WebSocket API.', rid, { ...cors, allow: 'GET, OPTIONS' });
    const len = Number(req.headers['content-length'] ?? 0);
    if (len > 0 || req.headers['transfer-encoding']) return fail(res, 413, 'PAYLOAD_TOO_LARGE', 'Request bodies are not accepted.', rid, cors);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (path === '/healthz') return send(res, 200, { status: 'ok' }, rid, cors);
    if (path === '/readyz') {
      try {
        await db.query('select 1');
        return send(res, store.isFailed ? 503 : 200, { status: store.isFailed ? 'degraded' : 'ready', commandSeq: core.ex.state.commandSeq, sessions: core.sessions.size }, rid, cors);
      } catch {
        return send(res, 503, { status: 'db_unavailable' }, rid, cors);
      }
    }
    if (path === '/metrics') {
      if (config.metricsToken) {
        const t = bearer(req) ?? '';
        const a = Buffer.from(t);
        const b = Buffer.from(config.metricsToken);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return fail(res, 401, 'UNAUTHENTICATED', 'Metrics token required.', rid);
      }
      return send(res, 200, core.metrics.render(), rid);
    }

    const limit = clampInt(url.searchParams.get('limit'), 50, 1, 200);
    const cursor = url.searchParams.get('cursor');

    if (path === '/api/v1/markets') {
      const status = url.searchParams.get('status');
      const category = url.searchParams.get('category');
      const all = Object.values(core.ex.state.markets)
        .filter((m) => (!status || m.status === status.toUpperCase()) && (!category || m.category === category))
        .sort((a, b) => a.closesAt - b.closesAt || (a.id < b.id ? -1 : 1));
      const after = cursor ? decodeCursor(cursor) : undefined;
      const start = after ? all.findIndex((m) => m.closesAt > Number(after[0]) || (m.closesAt === Number(after[0]) && m.id > after[1]!)) : 0;
      const page = start < 0 ? [] : all.slice(start, start + limit);
      const last = page.at(-1);
      return send(res, 200, { data: page.map((m) => core.summary(m)), nextCursor: page.length === limit && last ? encodeCursor([String(last.closesAt), last.id]) : null }, rid, cors);
    }
    const marketMatch = /^\/api\/v1\/markets\/([\w.-]{1,128})(\/trades)?$/.exec(path);
    if (marketMatch) {
      const m = core.ex.state.markets[marketMatch[1]!] ?? Object.values(core.ex.state.markets).find((x) => x.slug === marketMatch[1]);
      if (!m) return fail(res, 404, 'MARKET_NOT_FOUND', 'Market not found.', rid, cors);
      if (!marketMatch[2]) {
        const r = FEE_SCHEDULE[FEE_CATEGORY_FOR[m.category]];
        return send(res, 200, { data: { ...core.summary(m), fees: { takerBps: r.takerBps, makerBps: r.makerBps } } }, rid, cors);
      }
      const c = cursor ? decodeCursor(cursor) : undefined;
      const rows = (
        await db.query<Record<string, unknown>>(
          `select id, yes_price, shares, kind, taker_outcome, taker_side, ts from trades
           where market_id = $1 ${c ? 'and (ts, id) < ($3::timestamptz, $4)' : ''}
           order by ts desc, id desc limit $2`,
          c ? [m.id, limit, c[0], c[1]] : [m.id, limit],
        )
      ).rows;
      const last = rows.at(-1);
      return send(res, 200, { data: rows, nextCursor: rows.length === limit && last ? encodeCursor([new Date(last.ts as string).toISOString(), String(last.id)]) : null }, rid, cors);
    }

    if (path.startsWith('/api/v1/me')) {
      let accountId: string;
      try {
        accountId = requireSession(core.auth, bearer(req), Date.now()).address;
      } catch (e) {
        return fail(res, 401, isEngineError(e) ? e.code : 'UNAUTHENTICATED', 'Sign in required (Authorization: Bearer <session token>).', rid, cors);
      }
      if (path === '/api/v1/me') {
        const a = core.ex.state.accounts[accountId];
        if (!a) return fail(res, 404, 'ACCOUNT_NOT_FOUND', 'Account not found.', rid, cors);
        const { account, totals } = core.portfolio(accountId);
        return send(res, 200, { data: { account, totals } }, rid, cors);
      }
      if (path === '/api/v1/me/orders') {
        const st = url.searchParams.get('status') ?? 'all';
        const filter = st === 'open' ? `and status in ('OPEN','PARTIAL')` : st === 'closed' ? `and status not in ('OPEN','PARTIAL')` : '';
        const c = cursor ? decodeCursor(cursor) : undefined;
        const rows = (
          await db.query<Record<string, unknown>>(
            `select id, client_order_id, market_id, outcome, side, type, price, shares, filled_shares, reserved_micro, spent_micro, status, cancel_reason, created_at, updated_at
             from orders where account_id = $1 ${filter} ${c ? 'and (created_at, id) < ($3::timestamptz, $4)' : ''}
             order by created_at desc, id desc limit $2`,
            c ? [accountId, limit, c[0], c[1]] : [accountId, limit],
          )
        ).rows;
        const last = rows.at(-1);
        return send(res, 200, { data: rows, nextCursor: rows.length === limit && last ? encodeCursor([new Date(last.created_at as string).toISOString(), String(last.id)]) : null }, rid, cors);
      }
      if (path === '/api/v1/me/activity') {
        const c = cursor ? decodeCursor(cursor) : undefined;
        const rows = (
          await db.query<Record<string, unknown>>(
            `select id, market_id, kind, text, amount_micro, order_id, trade_id, ts from activity
             where account_id = $1 ${c ? 'and (ts, id) < ($3::timestamptz, $4)' : ''} order by ts desc, id desc limit $2`,
            c ? [accountId, limit, c[0], c[1]] : [accountId, limit],
          )
        ).rows;
        const last = rows.at(-1);
        return send(res, 200, { data: rows, nextCursor: rows.length === limit && last ? encodeCursor([new Date(last.ts as string).toISOString(), String(last.id)]) : null }, rid, cors);
      }
      if (path === '/api/v1/me/ledger') {
        const before = cursor ? Number(decodeCursor(cursor)[0]) : Number.MAX_SAFE_INTEGER;
        const accts = [`cash:${accountId}`, `locked:${accountId}`];
        const rows = (
          await db.query<Record<string, unknown>>(
            `select n, txn, debit_account, credit_account, amount_micro, reason, command_seq, ts from ledger_entries
             where (debit_account = any($1) or credit_account = any($1)) and n < $3 order by n desc limit $2`,
            [accts, limit, before],
          )
        ).rows;
        const last = rows.at(-1);
        return send(res, 200, { data: rows, nextCursor: rows.length === limit && last ? encodeCursor([String(last.n)]) : null }, rid, cors);
      }
    }
    return fail(res, 404, 'NOT_FOUND', 'Not found.', rid, cors);
  }

  // ── WebSocket ──────────────────────────────────────────────────────────────────────────
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
  const perIp = new Map<string, number>();

  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const origin = req.headers.origin;
    const ip = req.socket.remoteAddress ?? 'unknown';
    const reject = (status: number, why: string) => {
      log('warn', 'ws rejected', { why, ip, origin });
      socket.write(`HTTP/1.1 ${status} ${why}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== '/ws') return reject(404, 'Not Found');
    // Browsers always send Origin; reject cross-site pages (WebSocket hijacking). Non-browser
    // clients without Origin are allowed and still need a signed session to trade.
    if (origin && !config.allowedOrigins.includes(origin)) return reject(403, 'Forbidden');
    if ((perIp.get(ip) ?? 0) >= MAX_WS_PER_IP) return reject(429, 'Too Many Connections');
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, ip));
  });

  function onConnection(ws: WebSocket, ip: string) {
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    let alive = true;
    const session = core.connect((msg) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > SLOW_CONSUMER_BYTES) {
        log('warn', 'slow consumer disconnected', { session: session.id });
        ws.close(1013, 'slow consumer');
        return;
      }
      ws.send(JSON.stringify(msg));
    });
    ws.on('pong', () => (alive = true));
    const hb = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, HEARTBEAT_MS);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(1003, 'text only');
      let msg: unknown;
      try {
        msg = JSON.parse(String(data));
      } catch {
        core.metrics.invalidMessages.inc();
        return;
      }
      if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'sub' && session.subs.size >= MAX_SUBS_PER_SESSION) return;
      session.handle(msg);
    });
    ws.on('close', () => {
      clearInterval(hb);
      core.disconnect(session);
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
    });
    ws.on('error', () => ws.terminate());
  }

  // ── Clock ──────────────────────────────────────────────────────────────────────────────
  const timers: ReturnType<typeof setInterval>[] = [];
  let boundPort = 0;

  return {
    core,
    db,
    store,
    port: () => boundPort,
    async start() {
      if (!deps.manualClock) {
        feed.start?.();
        let last = Date.now();
        timers.push(
          setInterval(() => {
            const now = Date.now();
            try {
              core.tick(now - last);
            } catch (e) {
              log('error', 'tick failed', { err: e instanceof Error ? e.message : String(e) });
            }
            last = now;
          }, 250),
          setInterval(() => core.flush(), 100),
        );
      }
      await new Promise<void>((resolve) => http.listen(config.port, config.host, resolve));
      const addr = http.address();
      boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
      log('info', 'listening', { port: boundPort, origins: config.allowedOrigins, db: db.kind });
      return boundPort;
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      for (const t of timers) clearInterval(t);
      feed.stop?.();
      for (const c of wss.clients) c.close(1001, 'server shutting down');
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await store.close();
      await db.close();
      log('info', 'stopped', {});
    },
  };
}

function clampInt(v: string | null, d: number, min: number, max: number) {
  const n = v === null ? d : Number(v);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : d;
}
const encodeCursor = (parts: string[]) => Buffer.from(JSON.stringify(parts)).toString('base64url');
function decodeCursor(c: string): string[] {
  try {
    const v: unknown = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length <= 3) return v as string[];
  } catch {
    /* fall through */
  }
  throw Object.assign(new Error('bad cursor'), { status: 400 });
}
