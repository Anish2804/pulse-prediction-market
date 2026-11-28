/**
 * ExchangeClient: the UI's single connection to the exchange.
 *
 * Responsibilities
 *  - Typed RPC with timeouts (`rpc('placeOrder', …)` is fully typed from RpcMethods).
 *  - Ref-counted channel subscriptions: ten components watching `ticker` share ONE server subscription.
 *  - Sequence tracking: a missing delta (seq gap) triggers an automatic resubscribe, which returns a
 *    fresh snapshot. The UI can never silently drift from server state.
 *  - Frame batching: inbound messages are queued and applied once per animation frame, so a burst
 *    of 200 deltas causes one React render, not 200.
 *  - Network conditions for demos/tests: added latency, random message loss, and an offline switch
 *    that behaves like a dropped WebSocket (pending RPCs fail, channels resync on reconnect).
 */

import type { Channel, ClientMessage, RpcError, RpcMethod, RpcMethods, ServerMessage } from '@/server/protocol';

export type TransportStatus = 'open' | 'reconnected' | 'down';

export interface Transport {
  send(msg: ClientMessage): void;
  onMessage(cb: (msg: ServerMessage) => void): void;
  /** Real connection lifecycle (WebSocket). The worker transport never goes down. */
  onStatus?(cb: (s: TransportStatus) => void): void;
  close(): void;
}

export interface ChannelHandler {
  onSnapshot(data: unknown): void;
  onDelta(data: unknown): void;
}

export type ConnectionState = 'connecting' | 'online' | 'offline' | 'resyncing';

export interface ConnectionInfo {
  state: ConnectionState;
  /** serverTime − clientTime at handshake; used for countdowns. */
  clockOffsetMs: number;
  lastMessageAt: number;
  resyncs: number;
  droppedMessages: number;
  restored: boolean;
  /** 'demo' = in-browser exchange, 'server' = shared multi-user server. */
  mode: 'demo' | 'server' | 'unknown';
  /** Account this connection trades as (null = not signed in, server mode). */
  accountId: string | null;
  reconnects: number;
}

export interface NetworkConditions {
  latencyMs: number;
  dropRate: number; // 0..1 probability of losing each inbound delta
  offline: boolean;
}

export class ClientRpcError extends Error {
  readonly code: RpcError['code'];
  constructor(err: RpcError) {
    super(err.message);
    this.name = 'ClientRpcError';
    this.code = err.code;
  }
}

interface SubState {
  refs: number;
  handlers: Set<ChannelHandler>;
  lastSeq: number;
  hasSnapshot: boolean;
}

const RPC_TIMEOUT_MS = 10_000;

export class ExchangeClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  private subs = new Map<Channel, SubState>();
  private inbox: ServerMessage[] = [];
  private scheduled = false;
  private infoListeners = new Set<() => void>();
  private resyncing = new Set<Channel>();
  info: ConnectionInfo = { state: 'connecting', clockOffsetMs: 0, lastMessageAt: 0, resyncs: 0, droppedMessages: 0, restored: false, mode: 'unknown', accountId: null, reconnects: 0 };
  /** True while the real transport is disconnected (as opposed to simulated offline). */
  private linkDown = false;
  network: NetworkConditions = { latencyMs: 0, dropRate: 0, offline: false };
  /** Messages applied per frame, for the performance panel. */
  frameStats = { frames: 0, messages: 0, maxPerFrame: 0 };

  /**
   * @param batch Apply inbound messages once per animation frame (default). `false` applies each
   *   message immediately; it exists only to measure the optimisation (?batch=off).
   */
  constructor(
    private readonly transport: Transport,
    private readonly batch = true,
  ) {
    transport.onMessage((msg) => this.receive(msg));
    transport.onStatus?.((st) => {
      if (st === 'down') {
        this.linkDown = true;
        this.goOffline();
      } else if (st === 'reconnected') {
        this.linkDown = false;
        this.setInfo({ reconnects: this.info.reconnects + 1 });
        if (!this.network.offline) this.recoverAll();
      } else {
        this.linkDown = false;
      }
    });
  }

  private get offline() {
    return this.network.offline || this.linkDown;
  }

  private goOffline() {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new ClientRpcError({ code: 'DISCONNECTED', message: 'Connection lost. Your request may not have reached the exchange.' }));
      this.pending.delete(id);
    }
    this.setInfo({ state: 'offline' });
  }

  /** After any reconnect, local stream state is suspect: recover every channel from a snapshot. */
  private recoverAll() {
    this.setInfo({ state: 'resyncing' });
    for (const channel of this.subs.keys()) this.resync(channel);
    if (this.resyncing.size === 0) this.setInfo({ state: 'online' });
  }

  // ── Connection info (for useSyncExternalStore) ──────────────────────────────────────────

  subscribeInfo = (cb: () => void) => {
    this.infoListeners.add(cb);
    return () => this.infoListeners.delete(cb);
  };
  getInfo = () => this.info;
  private setInfo(patch: Partial<ConnectionInfo>) {
    this.info = { ...this.info, ...patch };
    for (const cb of this.infoListeners) cb();
  }

  serverNow(): number {
    return Date.now() + this.info.clockOffsetMs;
  }

  // ── Network conditions ─────────────────────────────────────────────────────────────────

  setNetwork(patch: Partial<NetworkConditions>) {
    const wasOffline = this.network.offline;
    this.network = { ...this.network, ...patch };
    if (!wasOffline && this.network.offline) this.goOffline();
    else if (wasOffline && !this.network.offline && !this.linkDown) this.recoverAll();
    for (const cb of this.infoListeners) cb();
  }

  private sendRaw(msg: ClientMessage) {
    // Simulated offline drops messages; a real WebSocket transport buffers while reconnecting.
    if (this.network.offline) return;
    if (this.network.latencyMs > 0) setTimeout(() => this.transport.send(msg), this.network.latencyMs / 2);
    else this.transport.send(msg);
  }

  // ── RPC ────────────────────────────────────────────────────────────────────────────────

  rpc<M extends RpcMethod>(method: M, ...args: RpcMethods[M]['params'] extends void ? [] : [RpcMethods[M]['params']]): Promise<RpcMethods[M]['result']> {
    if (this.offline) {
      return Promise.reject(new ClientRpcError({ code: 'DISCONNECTED', message: 'You are offline. Reconnect and try again.' }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ClientRpcError({ code: 'TIMEOUT', message: 'The exchange did not respond in time.' }));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.sendRaw({ t: 'rpc', id, method, params: args[0] });
    });
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────────────────

  subscribe(channel: Channel, handler: ChannelHandler): () => void {
    let s = this.subs.get(channel);
    if (!s) {
      s = { refs: 0, handlers: new Set(), lastSeq: 0, hasSnapshot: false };
      this.subs.set(channel, s);
      this.sendRaw({ t: 'sub', channel });
    }
    // Late subscribers need no replay: each channel's handler is a store that already holds
    // the materialised state, and components read from that store.
    s.refs++;
    s.handlers.add(handler);
    return () => {
      const cur = this.subs.get(channel);
      if (!cur) return;
      cur.handlers.delete(handler);
      cur.refs--;
      if (cur.refs <= 0) {
        this.subs.delete(channel);
        this.sendRaw({ t: 'unsub', channel });
      }
    };
  }

  private resync(channel: Channel) {
    const s = this.subs.get(channel);
    if (!s) return;
    this.resyncing.add(channel);
    s.lastSeq = 0;
    this.sendRaw({ t: 'unsub', channel });
    this.sendRaw({ t: 'sub', channel });
    this.setInfo({ resyncs: this.info.resyncs + 1, state: this.network.offline ? 'offline' : 'resyncing' });
  }

  // ── Inbound ────────────────────────────────────────────────────────────────────────────

  private receive(msg: ServerMessage) {
    if (this.network.offline) return; // a dropped socket delivers nothing
    if (msg.t === 'delta' && this.network.dropRate > 0 && Math.random() < this.network.dropRate) {
      this.setInfo({ droppedMessages: this.info.droppedMessages + 1 });
      return;
    }
    const deliver = () => {
      this.inbox.push(msg);
      if (this.batch) this.schedule();
      else this.drain();
    };
    if (this.network.latencyMs > 0) setTimeout(deliver, this.network.latencyMs / 2);
    else deliver();
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    const run = () => {
      this.scheduled = false;
      this.drain();
    };
    // Hidden tabs don't get animation frames; fall back to a timer so state stays current.
    if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && !document.hidden) requestAnimationFrame(run);
    else setTimeout(run, 50);
  }

  /** Apply every queued message in arrival order. Public for tests. */
  drain() {
    const batch = this.inbox;
    this.inbox = [];
    if (batch.length === 0) return;
    this.frameStats.frames++;
    this.frameStats.messages += batch.length;
    this.frameStats.maxPerFrame = Math.max(this.frameStats.maxPerFrame, batch.length);
    for (const msg of batch) this.apply(msg);
    this.info = { ...this.info, lastMessageAt: Date.now() };
    for (const cb of this.infoListeners) cb();
  }

  private apply(msg: ServerMessage) {
    switch (msg.t) {
      case 'ready': {
        const mode = msg.mode ?? 'demo';
        // Demo sessions are bound to the local account from the start.
        this.setInfo({ state: this.resyncing.size ? 'resyncing' : 'online', clockOffsetMs: msg.serverTime - Date.now(), restored: msg.restored, mode, ...(mode === 'demo' ? { accountId: 'you' } : {}) });
        return;
      }
      case 'authed':
        this.setInfo({ accountId: msg.accountId });
        return;
      case 'pong':
        return;
      case 'res': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new ClientRpcError(msg.error));
        return;
      }
      case 'snap': {
        const s = this.subs.get(msg.channel);
        if (!s) return;
        s.lastSeq = msg.seq;
        s.hasSnapshot = true;
        for (const h of s.handlers) h.onSnapshot(msg.data);
        if (this.resyncing.delete(msg.channel) && this.resyncing.size === 0 && !this.network.offline) this.setInfo({ state: 'online' });
        return;
      }
      case 'delta': {
        const s = this.subs.get(msg.channel);
        if (!s || !s.hasSnapshot) return; // deltas before a snapshot are meaningless
        if (msg.seq <= s.lastSeq) return; // duplicate or stale
        if (msg.seq !== s.lastSeq + 1) {
          // Gap: we missed something. Discard local state and recover from a snapshot.
          this.resync(msg.channel);
          return;
        }
        s.lastSeq = msg.seq;
        for (const h of s.handlers) h.onDelta(msg.data);
        return;
      }
    }
  }

  close() {
    this.transport.close();
  }
}

/** Transport backed by the exchange Web Worker. */
export function createWorkerTransport(feed: 'auto' | 'sim'): Transport & { worker: Worker; reset(): Promise<void>; persist(): void } {
  const worker = new Worker(new URL('../server/worker.ts', import.meta.url), { type: 'module', name: 'pulse-exchange' });
  let listener: ((m: ServerMessage) => void) | undefined;
  let resetResolve: (() => void) | undefined;
  worker.onmessage = (ev: MessageEvent<ServerMessage>) => {
    const m = ev.data;
    if (m.t === 'res' && m.id === -1) {
      resetResolve?.();
      return;
    }
    listener?.(m);
  };
  worker.postMessage({ t: 'init', feed });
  return {
    worker,
    send: (msg) => worker.postMessage(msg),
    onMessage: (cb) => {
      listener = cb;
    },
    close: () => worker.terminate(),
    persist: () => worker.postMessage({ t: 'persist' }),
    reset: () =>
      new Promise<void>((resolve) => {
        resetResolve = resolve;
        worker.postMessage({ t: 'reset' });
      }),
  };
}
