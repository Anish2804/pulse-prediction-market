/**
 * PostgreSQL persistence for ExchangeCore: event sourcing with group commit.
 *
 *  - Every successful engine command is appended to `commands`, together with its journal entries
 *    (`ledger_entries`) and the projections it changed (accounts, markets, orders, trades,
 *    positions, activity, resolutions), in ONE transaction per batch.
 *  - Batches close every `commitIntervalMs` (default 20 ms). A trading RPC is acknowledged only
 *    after the batch containing its command has committed (`waitForCommit`).
 *  - Every `checkpointEvery` commands, a JSON checkpoint of the whole state is written in the
 *    same transaction as the commands it covers, so checkpoint seq == last command seq in it.
 *  - Recovery = latest checkpoint + replay of later commands (deterministic engine).
 *  - If a commit fails, memory is ahead of the database. The store rejects every pending waiter
 *    and calls onFatal; the host exits ("crash-only") and the next boot recovers from the log.
 */
import type { Command, EngineEvent, EngineHooks, JournalEntry } from '@/engine/exchange';
import type { ExchangeState } from '@/engine/exchange';
import type { Metrics } from '@/server/metrics';
import type { Logger, PersistedState } from '@/server/core';
import type { Receipt } from '@/server/protocol';
import type { Db, Queryable } from './db';

type Row = unknown[];
interface Aux {
  sql: string;
  params: unknown[];
}

const iso = (ms: number) => new Date(ms).toISOString();

export interface StoreOptions {
  commitIntervalMs: number;
  checkpointEvery: number;
  onFatal: (err: unknown) => void;
}

export class PgStore {
  private commands: [number, Command][] = [];
  private journal: JournalEntry[] = [];
  private events: EngineEvent[] = [];
  private aux: Aux[] = [];
  private waiters: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> | undefined;
  private lastCheckpointSeq = 0;
  private failed = false;
  /** Set by the host once the core exists. */
  getSnapshot: () => PersistedState = () => {
    throw new Error('store not attached');
  };
  getState: () => ExchangeState = () => {
    throw new Error('store not attached');
  };

  /** Attached by the host (the registry lives on the core). */
  metrics: Metrics | undefined;

  constructor(
    private readonly db: Db,
    private readonly log: Logger,
    private readonly opts: StoreOptions,
  ) {}

  get isFailed() {
    return this.failed;
  }

  readonly hooks: EngineHooks = {
    onCommand: (cmd, seq) => {
      this.commands.push([seq, cmd]);
      this.schedule();
    },
    onJournal: (entries) => {
      this.journal.push(...entries);
    },
    onEvents: (events) => {
      this.events.push(...events);
    },
  };

  setLastCheckpoint(seq: number) {
    this.lastCheckpointSeq = seq;
  }

  /** Queue a write that must commit atomically with the current batch (sessions, receipts). */
  enqueue(sql: string, params: unknown[]) {
    this.aux.push({ sql, params });
    this.schedule();
  }

  sessionCreated(s: { tokenHash: string; address: string; accountId: string; issuedAt: number; expiresAt: number }) {
    this.enqueue(
      `insert into users (wallet_address, account_id) values ($1, $2)
       on conflict (wallet_address) do update set last_login_at = now()`,
      [s.address, s.accountId],
    );
    this.enqueue('insert into sessions (token_hash, address, account_id, issued_at, expires_at) values ($1, $2, $3, $4, $5)', [
      s.tokenHash,
      s.address,
      s.accountId,
      iso(s.issuedAt),
      iso(s.expiresAt),
    ]);
  }

  sessionRevoked(tokenHash: string) {
    this.enqueue('delete from sessions where token_hash = $1', [tokenHash]);
  }

  receipt(r: Receipt & { accountId: string }) {
    this.enqueue(
      `insert into transaction_receipts (trade_id, account_id, signature, address, memo, trade_hash, status, slot, verified_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       on conflict (trade_id) do update set signature = excluded.signature, status = excluded.status, slot = excluded.slot, verified_at = excluded.verified_at`,
      [r.tradeId, r.accountId, r.signature, r.address, r.memo, r.tradeHash, r.status, r.slot ?? null, r.verifiedAt ? iso(r.verifiedAt) : null, iso(r.createdAt)],
    );
  }

  /** Resolves when everything applied so far is durable. */
  waitForCommit(): Promise<void> {
    if (this.failed) return Promise.reject(new Error('persistence unavailable'));
    if (!this.commands.length && !this.aux.length && !this.flushing) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.schedule();
    });
  }

  private schedule() {
    if (this.timer || this.failed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.opts.commitIntervalMs);
  }

  /** Commit everything pending. Serialised: one batch in flight at a time. */
  async flush(forceCheckpoint = false): Promise<void> {
    if (this.flushing) {
      await this.flushing;
      if (this.commands.length || this.aux.length || forceCheckpoint) return this.flush(forceCheckpoint);
      return;
    }
    if (this.failed) return;
    if (!this.commands.length && !this.aux.length && !forceCheckpoint) {
      for (const w of this.waiters.splice(0)) w.resolve();
      return;
    }
    // ── Capture synchronously: state at this instant == state after every queued command ──
    const commands = this.commands.splice(0);
    const journal = this.journal.splice(0);
    const events = this.events.splice(0);
    const aux = this.aux.splice(0);
    const waiters = this.waiters.splice(0);
    const lastSeq = commands.at(-1)?.[0] ?? this.lastCheckpointSeq;
    const state = this.getState();
    const projections = this.project(state, commands, events);
    const checkpoint = (forceCheckpoint || lastSeq - this.lastCheckpointSeq >= this.opts.checkpointEvery) && lastSeq > 0 ? JSON.stringify(this.getSnapshot()) : undefined;

    const t0 = performance.now();
    this.flushing = (async () => {
      try {
        await this.db.tx(async (q) => {
          await insertMany(q, 'commands', ['seq', 'command'], commands.map(([seq, c]) => [seq, JSON.stringify(c)]), '($1, $2::json)');
          for (const p of projections) await p(q);
          await insertMany(
            q,
            'ledger_entries',
            ['n', 'txn', 'debit_account', 'credit_account', 'amount_micro', 'reason', 'command_seq', 'ts'],
            journal.map((e) => [e.n, e.txn, e.from, e.to, e.amountMicro, e.reason, e.commandSeq, iso(e.ts)]),
          );
          for (const a of aux) await q.query(a.sql, a.params);
          if (checkpoint) {
            await q.query('insert into checkpoints (seq, state) values ($1, $2::json) on conflict (seq) do update set state = excluded.state', [lastSeq, checkpoint]);
            await q.query('delete from checkpoints where seq < (select min(seq) from (select seq from checkpoints order by seq desc limit 3) k)');
          }
        });
        if (checkpoint) this.lastCheckpointSeq = lastSeq;
        this.metrics?.commitMs.observe(performance.now() - t0);
        this.metrics?.commitBatch.observe(commands.length);
        for (const w of waiters) w.resolve();
      } catch (err) {
        this.failed = true;
        this.metrics?.commitFailures.inc();
        this.log('error', 'commit failed; state is ahead of the database, shutting down for recovery', { err: err instanceof Error ? err.message : String(err), commands: commands.length });
        const e = new Error('Persistence failed. The exchange is restarting; your last action may not have been saved.');
        for (const w of [...waiters, ...this.waiters.splice(0)]) w.reject(e);
        this.opts.onFatal(err);
      } finally {
        this.flushing = undefined;
      }
    })();
    await this.flushing;
  }

  /** Build projection writers from what this batch changed. Runs synchronously (captures values). */
  private project(state: ExchangeState, commands: [number, Command][], events: EngineEvent[]): ((q: Queryable) => Promise<void>)[] {
    const seq = commands.at(-1)?.[0] ?? 0;
    const accountIds = new Set<string>();
    const marketIds = new Set<string>();
    const orders = new Map<string, Row>();
    const positions = new Map<string, Row>();
    const trades: Row[] = [];
    const activity: Row[] = [];
    for (const [, c] of commands) {
      if (c.c === 'createAccount') accountIds.add(c.a[0]);
      if (c.c === 'addMarket') marketIds.add(c.a[0].id);
    }
    for (const e of events) {
      switch (e.type) {
        case 'account':
          accountIds.add(e.accountId);
          break;
        case 'market':
          marketIds.add(e.marketId);
          break;
        case 'order': {
          const o = e.order;
          accountIds.add(o.accountId);
          marketIds.add(o.marketId);
          orders.set(o.id, [o.id, o.clientOrderId, o.accountId, o.marketId, o.outcome, o.side, o.type, o.price, o.shares, o.filledShares, o.reservedMicro, o.spentMicro, o.status, o.cancelReason ?? null, iso(o.createdAt), iso(o.updatedAt), seq]);
          break;
        }
        case 'position': {
          const p = e.position;
          accountIds.add(p.accountId);
          marketIds.add(p.marketId);
          positions.set(`${p.accountId}|${p.marketId}|${p.outcome}`, [p.accountId, p.marketId, p.outcome, p.shares, p.lockedShares, p.costMicro, p.realizedPnlMicro, p.feesPaidMicro, p.boughtShares, p.settled ? JSON.stringify(p.settled) : null, iso(p.updatedAt)]);
          break;
        }
        case 'trade': {
          const t = e.trade;
          accountIds.add(t.makerAccountId).add(t.takerAccountId);
          marketIds.add(t.marketId);
          trades.push([t.id, t.marketId, t.yesPrice, t.shares, t.kind, t.takerOutcome, t.takerSide, t.makerOrderId, t.takerOrderId, t.makerAccountId, t.takerAccountId, t.makerFeeMicro, t.takerFeeMicro, iso(t.ts), seq]);
          break;
        }
        case 'activity': {
          const a = e.activity;
          accountIds.add(a.accountId);
          activity.push([a.id, a.accountId, a.marketId ?? null, a.kind, a.text, a.amountMicro ?? null, a.orderId ?? null, a.tradeId ?? null, iso(a.ts)]);
          break;
        }
        case 'book':
          break;
      }
    }
    const accountRows: Row[] = [];
    for (const id of accountIds) {
      const a = state.accounts[id];
      if (a) accountRows.push([a.id, a.name, a.isBot, a.cashMicro, a.lockedMicro, a.promoMicro, a.volumeMicro, iso(a.createdAt), seq]);
    }
    const marketRows: Row[] = [];
    const resolutionRows: Row[] = [];
    for (const id of marketIds) {
      const m = state.markets[id];
      if (!m) continue;
      marketRows.push([m.id, m.slug, m.question, m.category, m.kind, m.status, iso(m.closesAt), m.outcome ?? null, JSON.stringify(m), seq]);
      if (m.status === 'RESOLVED' || m.status === 'VOID') resolutionRows.push([m.id, m.status === 'VOID' ? 'VOID' : m.outcome, m.voidReason ?? null, iso(m.resolvedAt ?? Date.now())]);
    }
    return [
      (q) =>
        insertMany(q, 'accounts', ['id', 'name', 'is_bot', 'cash_micro', 'locked_micro', 'promo_micro', 'volume_micro', 'created_at', 'updated_seq'], accountRows, undefined,
          'on conflict (id) do update set cash_micro = excluded.cash_micro, locked_micro = excluded.locked_micro, volume_micro = excluded.volume_micro, updated_seq = excluded.updated_seq'),
      (q) =>
        insertMany(q, 'markets', ['id', 'slug', 'question', 'category', 'kind', 'status', 'closes_at', 'outcome', 'data', 'updated_seq'], marketRows, undefined,
          'on conflict (id) do update set status = excluded.status, outcome = excluded.outcome, data = excluded.data, updated_seq = excluded.updated_seq'),
      (q) =>
        insertMany(q, 'orders', ['id', 'client_order_id', 'account_id', 'market_id', 'outcome', 'side', 'type', 'price', 'shares', 'filled_shares', 'reserved_micro', 'spent_micro', 'status', 'cancel_reason', 'created_at', 'updated_at', 'updated_seq'], [...orders.values()], undefined,
          'on conflict (id) do update set shares = excluded.shares, filled_shares = excluded.filled_shares, reserved_micro = excluded.reserved_micro, spent_micro = excluded.spent_micro, status = excluded.status, cancel_reason = excluded.cancel_reason, updated_at = excluded.updated_at, updated_seq = excluded.updated_seq'),
      (q) => insertMany(q, 'trades', ['id', 'market_id', 'yes_price', 'shares', 'kind', 'taker_outcome', 'taker_side', 'maker_order_id', 'taker_order_id', 'maker_account_id', 'taker_account_id', 'maker_fee_micro', 'taker_fee_micro', 'ts', 'command_seq'], trades, undefined, 'on conflict (id) do nothing'),
      (q) =>
        insertMany(q, 'positions', ['account_id', 'market_id', 'outcome', 'shares', 'locked_shares', 'cost_micro', 'realized_pnl_micro', 'fees_paid_micro', 'bought_shares', 'settled', 'updated_at'], [...positions.values()], undefined,
          'on conflict (account_id, market_id, outcome) do update set shares = excluded.shares, locked_shares = excluded.locked_shares, cost_micro = excluded.cost_micro, realized_pnl_micro = excluded.realized_pnl_micro, fees_paid_micro = excluded.fees_paid_micro, bought_shares = excluded.bought_shares, settled = excluded.settled, updated_at = excluded.updated_at'),
      (q) => insertMany(q, 'activity', ['id', 'account_id', 'market_id', 'kind', 'text', 'amount_micro', 'order_id', 'trade_id', 'ts'], activity, undefined, 'on conflict (id) do nothing'),
      (q) => insertMany(q, 'market_resolutions', ['market_id', 'result', 'reason', 'resolved_at'], resolutionRows, undefined, 'on conflict (market_id) do nothing'),
    ];
  }

  /** Final commit + checkpoint on graceful shutdown. */
  async close() {
    clearTimeout(this.timer);
    if (!this.failed) await this.flush(true);
  }
}

/** Multi-row INSERT in chunks (PostgreSQL allows at most 65,535 bind parameters per statement). */
async function insertMany(q: Queryable, table: string, cols: string[], rows: Row[], rowTemplate?: string, conflict = '') {
  if (!rows.length) return;
  const perRow = cols.length;
  const chunk = Math.max(1, Math.floor(60_000 / perRow));
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const values = part.map((r, j) => {
      params.push(...r);
      const offset = j * perRow;
      if (rowTemplate) return rowTemplate.replace(/\$(\d+)/g, (_, n: string) => `$${Number(n) + offset}`);
      return `(${cols.map((_, k) => `$${offset + k + 1}`).join(', ')})`;
    });
    await q.query(`insert into ${table} (${cols.join(', ')}) values ${values.join(', ')} ${conflict}`, params);
  }
}

export interface RecoveryData {
  restored: PersistedState | undefined;
  replay: Command[];
  checkpointSeq: number;
  lastSeq: number;
  /** Live sessions (token hash → session) and receipts: committed outside checkpoints, so tables are authoritative. */
  sessions: Record<string, { token: string; address: string; issuedAt: number; expiresAt: number }>;
  receipts: Record<string, Receipt & { accountId: string }>;
}

/** Load what recovery needs: latest checkpoint, commands after it, live sessions and receipts. */
export async function loadRecovery(db: Db): Promise<RecoveryData> {
  const cp = (await db.query<{ seq: number; state: PersistedState | string }>('select seq, state from checkpoints order by seq desc limit 1')).rows[0];
  const checkpointSeq = cp ? Number(cp.seq) : 0;
  const replay = (await db.query<{ command: Command | string }>('select command from commands where seq > $1 order by seq', [checkpointSeq])).rows.map((r) =>
    typeof r.command === 'string' ? (JSON.parse(r.command) as Command) : r.command,
  );
  const restored = cp ? (typeof cp.state === 'string' ? (JSON.parse(cp.state) as PersistedState) : cp.state) : undefined;
  const sessions: RecoveryData['sessions'] = {};
  for (const r of (await db.query<{ token_hash: string; address: string; issued_at: Date; expires_at: Date }>('select token_hash, address, issued_at, expires_at from sessions where expires_at > now()')).rows) {
    sessions[r.token_hash] = { token: '', address: r.address, issuedAt: new Date(r.issued_at).getTime(), expiresAt: new Date(r.expires_at).getTime() };
  }
  const receipts: RecoveryData['receipts'] = {};
  for (const r of (await db.query<Record<string, unknown>>('select * from transaction_receipts')).rows) {
    receipts[String(r.trade_id)] = {
      tradeId: String(r.trade_id),
      accountId: String(r.account_id),
      marketId: '',
      signature: String(r.signature),
      address: String(r.address),
      memo: String(r.memo),
      tradeHash: String(r.trade_hash),
      status: r.status as Receipt['status'],
      ...(r.slot !== null && r.slot !== undefined ? { slot: Number(r.slot) } : {}),
      createdAt: new Date(r.created_at as string).getTime(),
      ...(r.verified_at ? { verifiedAt: new Date(r.verified_at as string).getTime() } : {}),
    };
  }
  const last = (await db.query<{ seq: number | null }>('select max(seq) as seq from commands')).rows[0]?.seq;
  return { restored, replay, checkpointSeq, lastSeq: last === null || last === undefined ? 0 : Number(last), sessions, receipts };
}
