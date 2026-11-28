/**
 * ExchangeServer: the demo-mode host of ExchangeCore. One core, one session bound to the local
 * demo account. Used by the Web Worker and by tests; the multi-user host is server/node/.
 */
import type { Exchange } from '@/engine/exchange';
import { USER_ID, type PriceSource, type SimState, type Simulator } from '@/sim/simulator';
import type { AuthState } from './auth';
import { ExchangeCore, type PersistedState, type Session } from './core';
import type { FetchLike } from './receipts';
import type { ClientMessage, FeedStatus, Receipt, ServerMessage } from './protocol';

export { downsample, toCandles, PERSIST_SCHEMA, type PersistedState } from './core';

export interface ServerDeps {
  send: (msg: ServerMessage) => void;
  feed: PriceSource & { mode: FeedStatus['mode']; prices: FeedStatus['prices'] };
  now?: () => number;
  fetchImpl?: FetchLike;
  restored?: PersistedState | undefined;
  seed?: number;
}

export class ExchangeServer {
  readonly core: ExchangeCore;
  readonly session: Session;

  constructor(deps: ServerDeps) {
    this.core = new ExchangeCore({
      mode: 'demo',
      feed: deps.feed,
      ...(deps.now ? { now: deps.now } : {}),
      fetchImpl: deps.fetchImpl,
      restored: deps.restored,
      ...(deps.seed !== undefined ? { seed: deps.seed } : {}),
    });
    this.session = this.core.connect(deps.send, USER_ID);
  }

  get ex(): Exchange {
    return this.core.ex;
  }
  get sim(): SimState {
    return this.core.sim;
  }
  get simulator(): Simulator {
    return this.core.simulator;
  }
  get auth(): AuthState {
    return this.core.auth;
  }
  get receipts(): Record<string, Receipt> {
    return this.core.receipts;
  }
  get dirty() {
    return this.core.dirty;
  }
  set dirty(v: boolean) {
    this.core.dirty = v;
  }

  handle(msg: ClientMessage | unknown) {
    this.session.handle(msg);
  }
  tick(dtMs: number) {
    this.core.tick(dtMs);
  }
  flush() {
    this.core.flush();
  }
  markFeedDirty() {
    this.core.markFeedDirty();
  }
  snapshot(): PersistedState {
    return this.core.snapshot();
  }
  notePersist(ms: number) {
    this.core.lastPersistMs = ms;
  }
  invariants() {
    return this.core.invariants();
  }
}
